"""Chat hand-off between two Runtimes with separate databases and data roots."""

from __future__ import annotations

import json
import tarfile
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi import FastAPI
from git import Repo
from local_runtime.chat.sessions import SessionManager
from local_runtime.deps import get_session_manager, get_settings, get_workspace_store
from local_runtime.handoff.archive import HandoffError
from local_runtime.handoff.chat_bundle import (
    complete_handoff,
    export_chat,
    handoff_prompt_section,
    import_chat,
)
from local_runtime.handoff.http_router import router as handoff_router
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    chat_pending_path,
    workspace_memory_dir,
)
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from local_runtime.settings import RuntimeSettings
from pydantic_ai.messages import ModelResponse, TextPart

USER = "user-1"


@dataclass
class Runtime:
    manager: SessionManager
    workspace_id: str
    root: Path

    @property
    def data_root(self) -> Path:
        return self.manager.settings.resolved_data_dir


async def _runtime(tmp_path: Path, name: str, monkeypatch: pytest.MonkeyPatch) -> Runtime:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    settings = RuntimeSettings(
        dev_mode=True,
        default_user_id=USER,
        scope_user_id=name,
        default_cwd=tmp_path,
        db_path=tmp_path / f"{name}.db",
        lock_path=tmp_path / f"{name}.lock",
    )
    engine = await create_engine(settings.db_path)
    await init_tables(engine)
    manager = SessionManager(settings, MagicMock(), session_factory=create_session_factory(engine))
    manager.auth.effective_identity = AsyncMock(return_value=(USER, None))
    root = tmp_path / name / "project"
    root.mkdir(parents=True)
    workspace = await manager.workspace_store.upsert(
        str(root), client_context={"host_client": "desktop", "platform": name, "shell": "sh"}
    )
    return Runtime(manager=manager, workspace_id=workspace.id, root=root.resolve())


async def _seed_chat(source: Runtime) -> str:
    manager = source.manager
    chat = await manager.chat_repository.create_chat(
        workspace_id=source.workspace_id,
        title="Port the parser",
        client_context={"host_client": "desktop", "platform": "darwin", "shell": "zsh"},
    )
    await manager.message_store.append_user_turn(
        workspace_id=source.workspace_id, chat_id=chat.chat_id, content="Fix src/parser.py"
    )
    await manager.message_store.append_model_messages(
        workspace_id=source.workspace_id,
        chat_id=chat.chat_id,
        messages=[ModelResponse(parts=[TextPart(content="Done. Edited parser.py.")])],
    )
    await manager.chat_repository.update_chat(chat.chat_id, is_pinned=True)
    folder = chat_dir(source.data_root, source.workspace_id, chat.chat_id)
    (folder / "plans").mkdir()
    (folder / "plans" / "parser.md").write_text("# Plan\n")
    scratchpad = folder / "scratchpad"
    (scratchpad / "work").mkdir(parents=True)
    (scratchpad / "work" / "notes.md").write_text("notes\n")
    (scratchpad / "manifest.json").write_text(
        json.dumps(
            {
                "version": 1,
                "workspace_id": source.workspace_id,
                "chat_id": chat.chat_id,
                "owner_id": USER,
                "references": {
                    "ref_0123456789abcdef": {
                        "type": "scratch_ref",
                        "scratch_type": "folder",
                        "ref_id": "ref_0123456789abcdef",
                        "token": "scratch:folder:ref_0123456789abcdef",
                        "provider_id": "local",
                        "display_name": "src",
                        "target": {
                            "kind": "local_path",
                            "canonical_path": str(source.root / "src"),
                        },
                        "state": "claimed",
                        "message_ids": [],
                    }
                },
            }
        )
    )
    memory = workspace_memory_dir(source.data_root, source.workspace_id)
    memory.mkdir(parents=True)
    (memory / "parser_quirks.md").write_text("---\nname: Parser quirks\n---\nTabs matter.\n")
    return chat.chat_id


@pytest.fixture
async def runtimes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Runtime, Runtime]:
    source = await _runtime(tmp_path, "mac", monkeypatch)
    target = await _runtime(tmp_path, "devbox", monkeypatch)
    return source, target


async def _export(source: Runtime, chat_id: str, tmp_path: Path) -> Path:
    archive = tmp_path / f"chat-{chat_id}.tar.gz"
    await export_chat(
        source.manager, workspace_id=source.workspace_id, chat_id=chat_id, output=archive
    )
    return archive


@pytest.mark.asyncio
async def test_chat_moves_with_history_scratchpad_plans_and_memory(runtimes, tmp_path):
    source, target = runtimes
    chat_id = await _seed_chat(source)
    original = await source.manager.store.get_chat_by_id(chat_id)

    archive = await _export(source, chat_id, tmp_path)
    with tarfile.open(archive, "r:gz") as tar:
        names = set(tar.getnames())
    assert {"manifest.json", "chat/meta.json", "chat/segment-000.jsonl"} <= names
    assert "chat/plans/parser.md" in names
    assert "memory/parser_quirks.md" in names

    chat, warnings = await import_chat(
        target.manager, workspace_id=target.workspace_id, archive=archive, source_space="This Mac"
    )

    assert warnings == []
    assert chat.chat_id == chat_id  # free on the target, so it is kept
    assert chat.title == "Port the parser"
    assert chat.is_pinned is True
    assert chat.created_at == original.created_at
    assert chat.metadata["handoff"]["from_space"] == "This Mac"
    assert chat.metadata["handoff"]["from_workspace_root"] == str(source.root)
    assert chat.extra["client_context"] == {
        "host_client": "desktop",
        "client_name": None,
        "platform": "devbox",
        "shell": "sh",
    }
    assert await target.manager.chat_repository.get_chat_workspace_id(chat_id) == target.workspace_id

    history = await target.manager.message_store.read_agent_history(
        workspace_id=target.workspace_id, chat_id=chat_id
    )
    assert len(history) == 2
    folder = chat_dir(target.data_root, target.workspace_id, chat_id)
    meta = json.loads((folder / "meta.json").read_text())
    assert meta["workspace_id"] == target.workspace_id
    assert (folder / "plans" / "parser.md").read_text() == "# Plan\n"
    assert (folder / "scratchpad" / "work" / "notes.md").read_text() == "notes\n"
    manifest = json.loads((folder / "scratchpad" / "manifest.json").read_text())
    assert manifest["workspace_id"] == target.workspace_id
    assert manifest["references"]["ref_0123456789abcdef"]["target"]["canonical_path"] == str(target.root / "src")
    memory = workspace_memory_dir(target.data_root, target.workspace_id)
    assert (memory / "parser_quirks.md").read_text().endswith("Tabs matter.\n")
    # No staging leftovers beside the published Chat.
    assert [path.name for path in folder.parent.iterdir()] == [chat_id]


@pytest.mark.asyncio
async def test_importing_a_taken_chat_id_publishes_a_fresh_chat(runtimes, tmp_path):
    source, target = runtimes
    chat_id = await _seed_chat(source)
    archive = await _export(source, chat_id, tmp_path)
    first, _ = await import_chat(target.manager, workspace_id=target.workspace_id, archive=archive)
    memory = workspace_memory_dir(target.data_root, target.workspace_id)
    (memory / "parser_quirks.md").write_text("edited on the target\n")

    second, _ = await import_chat(target.manager, workspace_id=target.workspace_id, archive=archive)

    assert first.chat_id == chat_id
    assert second.chat_id != chat_id
    assert second.metadata["external_chat_id"] == second.chat_id
    assert second.metadata["handoff"]["from_chat_id"] == chat_id
    folder = chat_dir(target.data_root, target.workspace_id, second.chat_id)
    assert json.loads((folder / "meta.json").read_text())["chat_id"] == second.chat_id
    assert json.loads((folder / "scratchpad" / "manifest.json").read_text())["chat_id"] == second.chat_id
    # Existing memory entries are never overwritten.
    assert (memory / "parser_quirks.md").read_text() == "edited on the target\n"


@pytest.mark.asyncio
async def test_export_refuses_a_chat_waiting_for_input_or_running(runtimes, tmp_path):
    source, _ = runtimes
    chat_id = await _seed_chat(source)
    pending = chat_pending_path(source.data_root, source.workspace_id, chat_id)
    pending.write_text("{}")

    with pytest.raises(HandoffError) as waiting:
        await _export(source, chat_id, tmp_path)
    assert waiting.value.code == "handoff_chat_awaiting_input"
    pending.unlink()

    running = SimpleNamespace(current_turn_task=SimpleNamespace(done=lambda: False))
    source.manager.chat_agents.get = lambda _chat_id: running
    with pytest.raises(HandoffError) as busy:
        await _export(source, chat_id, tmp_path)
    assert busy.value.code == "handoff_chat_busy"
    assert busy.value.status_code == 409


@pytest.mark.asyncio
async def test_export_rejects_a_chat_from_another_workspace(runtimes, tmp_path):
    source, _ = runtimes
    chat_id = await _seed_chat(source)
    other = await source.manager.workspace_store.upsert(str(tmp_path))

    with pytest.raises(HandoffError) as error:
        await export_chat(
            source.manager, workspace_id=other.id, chat_id=chat_id, output=tmp_path / "x.tar.gz"
        )
    assert error.value.status_code == 404


@pytest.mark.asyncio
async def test_complete_records_the_destination_and_archives(runtimes):
    source, _ = runtimes
    chat_id = await _seed_chat(source)

    archived = await complete_handoff(
        source.manager,
        workspace_id=source.workspace_id,
        chat_id=chat_id,
        target_space="devbox",
        target_host="devbox.internal",
        target_workspace_root="/home/me/project",
        target_chat_id=chat_id,
        archive=True,
    )

    chat = await source.manager.store.get_chat_by_id(chat_id)
    assert archived is True
    assert chat.status == "archived"
    assert chat.metadata["handed_off_to"]["space"] == "devbox"
    assert chat.metadata["handed_off_to"]["workspace_root"] == "/home/me/project"
    # The conversation stays on disk for the recycle bin.
    assert (chat_dir(source.data_root, source.workspace_id, chat_id) / "segment-000.jsonl").is_file()


@pytest.mark.asyncio
async def test_complete_keeps_a_chat_that_changed_after_the_export(runtimes, tmp_path):
    source, _ = runtimes
    chat_id = await _seed_chat(source)
    archive = tmp_path / "chat.tar.gz"
    manifest = await export_chat(
        source.manager, workspace_id=source.workspace_id, chat_id=chat_id, output=archive
    )
    complete: dict[str, Any] = {
        "workspace_id": source.workspace_id,
        "chat_id": chat_id,
        "target_space": "devbox",
        "target_host": None,
        "target_workspace_root": "/home/me/project",
        "target_chat_id": chat_id,
        "archive": True,
        "expected_revision": manifest["revision"],
    }
    # Someone keeps talking to the Chat on the source while the project copies.
    await source.manager.message_store.append_user_turn(
        workspace_id=source.workspace_id, chat_id=chat_id, content="one more thing"
    )

    with pytest.raises(HandoffError) as error:
        await complete_handoff(source.manager, **complete)

    assert error.value.code == "handoff_chat_changed"
    chat = await source.manager.store.get_chat_by_id(chat_id)
    assert chat.status == "active"
    assert "handed_off_to" not in chat.metadata

    # An unchanged Chat completes.
    fresh = await export_chat(
        source.manager, workspace_id=source.workspace_id, chat_id=chat_id, output=tmp_path / "again.tar.gz"
    )
    assert await complete_handoff(source.manager, **{**complete, "expected_revision": fresh["revision"]}) is True


@pytest.mark.asyncio
async def test_a_chat_arriving_twice_at_once_is_refused(runtimes, tmp_path):
    from local_runtime.handoff.archive import exclusive

    source, target = runtimes
    chat_id = await _seed_chat(source)
    archive = await _export(source, chat_id, tmp_path)

    with exclusive(
        f"chat:{target.data_root.resolve()}:{chat_id}", code="busy", message="busy"
    ):
        with pytest.raises(HandoffError) as error:
            await import_chat(target.manager, workspace_id=target.workspace_id, archive=archive)

    assert error.value.code == "handoff_chat_import_busy"


@pytest.mark.asyncio
async def test_a_losing_import_never_removes_the_published_chat(runtimes, tmp_path, monkeypatch):
    from local_runtime.handoff import chat_bundle

    source, target = runtimes
    chat_id = await _seed_chat(source)
    archive = await _export(source, chat_id, tmp_path)
    await import_chat(target.manager, workspace_id=target.workspace_id, archive=archive)
    published = chat_dir(target.data_root, target.workspace_id, chat_id)

    # Another import that wrongly believes the ID is still free (a race).
    async def free(*_args: Any) -> bool:
        return False

    monkeypatch.setattr(chat_bundle, "_chat_id_taken", free)
    with pytest.raises(OSError):
        await import_chat(target.manager, workspace_id=target.workspace_id, archive=archive)

    assert (published / "segment-000.jsonl").is_file()
    history = await target.manager.message_store.read_agent_history(
        workspace_id=target.workspace_id, chat_id=chat_id
    )
    assert len(history) == 2


def test_prompt_section_maps_the_old_project_location():
    metadata: dict[str, Any] = {
        "handoff": {"from_space": "This Mac", "from_workspace_root": "/Users/me/project"}
    }

    section = handoff_prompt_section(metadata, "/home/me/project")

    assert section is not None
    assert "handed off from This Mac" in section
    assert "`/Users/me/project`" in section
    assert "`/home/me/project`" in section
    assert handoff_prompt_section({}, "/x") is None
    same = handoff_prompt_section({"handoff": {"from_workspace_root": "/x"}}, "/x")
    assert same is not None and "now lives at" not in same


def test_system_prompt_carries_the_handoff_note():
    from local_runtime.chat.runtime_builder import ChatRuntimeBuilder
    from local_runtime.schemas.common import ClientContext

    builder = ChatRuntimeBuilder.__new__(ChatRuntimeBuilder)
    workspace = SimpleNamespace(
        workspace_root=Path("/home/me/project"),
        environment_block=lambda _context, **_: "Environment:\n- Workspace root: /home/me/project",
    )

    def compose(metadata: dict[str, Any]) -> str:
        # The build passes the prompt sections it recorded in its inputs snapshot.
        section = handoff_prompt_section(metadata, str(workspace.workspace_root))
        return str(
            builder._compose_instructions(
                workspace=workspace,
                client_context=ClientContext(),
                harness_mode="edit",
                agents_md=None,
                active_plan=None,
                extra_sections=[section] if section else [],
            )
        )

    moved = compose({"handoff": {"from_space": "This Mac", "from_workspace_root": "/Users/me/project"}})
    assert "handed off from This Mac" in moved
    assert "`/Users/me/project`" in moved
    assert "handed off" not in compose({})


def _app(runtime: Runtime) -> FastAPI:
    app = FastAPI()
    app.include_router(handoff_router)
    app.dependency_overrides[get_session_manager] = lambda: runtime.manager
    app.dependency_overrides[get_settings] = lambda: runtime.manager.settings
    app.dependency_overrides[get_workspace_store] = lambda: runtime.manager.workspace_store
    return app


def _client(runtime: Runtime) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=_app(runtime)), base_url="http://runtime")


@pytest.mark.asyncio
async def test_full_handoff_over_http(runtimes, tmp_path):
    source, target = runtimes
    with Repo.init(source.root, initial_branch="main") as repo:
        with repo.config_writer() as config:
            config.set_value("user", "name", "Hand-off Test")
            config.set_value("user", "email", "handoff@example.test")
        (source.root / "src").mkdir()
        (source.root / "src" / "parser.py").write_text("print('parse')\n")
        repo.git.add(A=True)
        repo.git.commit(m="initial")
    chat_id = await _seed_chat(source)

    async with _client(source) as source_http, _client(target) as target_http:
        described = await source_http.post(f"/api/workspaces/{source.workspace_id}/handoff/project")
        assert described.status_code == 200, described.text
        project = described.json()
        assert project["name"] == "project"
        assert project["git"]["branch"] == "main"

        planned = await target_http.post("/api/handoff/plan", json={
            "project_id": project["project_id"],
            "name": project["name"],
            "root_commits": project["git"]["root_commits"],
        })
        assert planned.status_code == 200, planned.text
        plan = planned.json()
        assert plan["mode"] == "create"
        destination = Path(plan["path"])
        assert destination == target.data_root.resolve() / "handoff-projects" / project["project_id"] / "project"

        files = await source_http.post(
            f"/api/workspaces/{source.workspace_id}/handoff/files", json={"mode": "create"}
        )
        assert files.status_code == 200, files.text
        assert files.headers["content-type"] == "application/gzip"
        assert files.headers["x-cairnly-handoff-files"] == "1"
        assert int(files.headers["content-length"]) == len(files.content)

        unpacked = await target_http.post(
            "/api/handoff/files", params={"mode": "create"}, content=files.content
        )
        assert unpacked.status_code == 200, unpacked.text
        assert unpacked.json()["branch"] == "main"
        assert unpacked.json()["workspace_root"] == str(destination)
        assert (destination / "src" / "parser.py").is_file()

        registered = await target.manager.workspace_store.upsert(str(destination))
        bundle = await source_http.get(
            f"/api/workspaces/{source.workspace_id}/chats/{chat_id}/handoff"
        )
        assert bundle.status_code == 200, bundle.text
        imported = await target_http.post(
            f"/api/workspaces/{registered.id}/chats/handoff",
            params={"source_space": "This Mac"},
            content=bundle.content,
        )
        assert imported.status_code == 200, imported.text
        body = imported.json()
        assert body["chat"]["chat_id"] == chat_id
        assert body["chat"]["workspace_root"] == str(destination)
        assert body["chat"]["metadata"]["handoff"]["from_space"] == "This Mac"

        completed = await source_http.post(
            f"/api/workspaces/{source.workspace_id}/chats/{chat_id}/handoff/complete",
            json={
                "target_space": "devbox",
                "target_workspace_root": str(destination),
                "target_chat_id": chat_id,
            },
        )
        assert completed.status_code == 200, completed.text
        assert bundle.headers["x-cairnly-handoff-revision"]
        assert completed.json() == {"chat_id": chat_id, "archived": True}

        # The target now holds the project, so another fresh copy is refused.
        again = await target_http.post(
            "/api/handoff/files", params={"mode": "create"}, content=files.content
        )
        assert again.status_code == 409
        assert again.json()["detail"]["code"] == "handoff_destination_changed"

        empty = await target_http.post(
            f"/api/workspaces/{registered.id}/chats/handoff", content=b""
        )
        assert empty.status_code == 400
        assert empty.json()["detail"]["code"] == "handoff_archive_empty"

    # Spooled archives are removed once each request finishes.
    for runtime in runtimes:
        staging = runtime.data_root / "handoff" / "archives"
        assert not staging.exists() or list(staging.iterdir()) == []
