"""A project is its folder, whatever key its client sends.

Desktop changed its SSH workspace key format. With the key deciding identity,
registering the same folder under the new key minted a fresh workspace ID and
left every chat on the old row, where the client no longer looked.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.memory import MarkdownMemoryStore
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    workspace_dir,
    workspace_memory_dir,
)
from local_runtime.persistence.sql.models import ChatModel, WorkspaceAliasModel, WorkspaceModel
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from local_runtime.settings import RuntimeSettings
from local_runtime.workspace import merge
from local_runtime.workspace.merge import fold_duplicate_workspaces
from local_runtime.workspace.project_settings import merge_project_settings, read_project_settings
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import select
from sqlalchemy import update as sa_update

USER = "user-1"
LEGACY_KEY = "ssh://alias:devbox:22/%2Fhome%2Fdev%2Fproject"
CURRENT_KEY = "ssh://alias:dev@devbox:22/%2Fhome%2Fdev%2Fproject"
EARLIER = "2026-10-01T00:00:00+00:00"
LATER = "2026-10-07T00:00:00+00:00"


@pytest.fixture
async def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SessionManager:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    settings = RuntimeSettings(
        dev_mode=True,
        default_user_id=USER,
        scope_user_id="devbox",
        default_cwd=tmp_path,
        db_path=tmp_path / "cairnly.db",
        lock_path=tmp_path / "cairnly.lock",
    )
    engine = await create_engine(settings.db_path)
    await init_tables(engine)
    manager = SessionManager(settings, MagicMock(), session_factory=create_session_factory(engine))
    manager.auth.effective_identity = AsyncMock(return_value=(USER, None))
    return manager


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    root.mkdir()
    return root.resolve()


def _data_root(manager: SessionManager) -> Path:
    return manager.settings.resolved_data_dir


async def _registered_by_key(
    manager: SessionManager, root: Path, key: str, *, accessed: str, worktree: dict | None = None
) -> str:
    """A row as key-decided registration left it: same folder, its own ID."""
    workspace_id = f"ws_{uuid.uuid4().hex[:12]}"
    async with manager.session_factory() as session:
        session.add(
            WorkspaceModel(
                id=workspace_id,
                workspace_root=str(root),
                workspace_key=key,
                cwd=str(root),
                client_context={},
                worktree=worktree,
                created_at=accessed,
                updated_at=accessed,
                last_accessed_at=accessed,
            )
        )
        await session.commit()
    return workspace_id


async def _seed_chat(manager: SessionManager, workspace_id: str, title: str) -> str:
    chat = await manager.chat_repository.create_chat(
        workspace_id=workspace_id,
        title=title,
        client_context={"host_client": "desktop", "platform": "linux", "shell": "bash"},
    )
    await manager.message_store.append_user_turn(
        workspace_id=workspace_id, chat_id=chat.chat_id, content=f"{title}?"
    )
    await manager.message_store.append_model_messages(
        workspace_id=workspace_id,
        chat_id=chat.chat_id,
        messages=[ModelResponse(parts=[TextPart(content=f"{title}!")])],
    )
    scratchpad = chat_dir(_data_root(manager), workspace_id, chat.chat_id) / "scratchpad"
    scratchpad.mkdir(parents=True)
    (scratchpad / "manifest.json").write_text(
        json.dumps(
            {"version": 1, "workspace_id": workspace_id, "chat_id": chat.chat_id, "owner_id": USER}
        )
    )
    return chat.chat_id


async def _last_chatted(manager: SessionManager, workspace_id: str, when: str) -> None:
    """Date a row's chats, which counts as using it when folds pick a survivor."""
    async with manager.session_factory() as session:
        await session.execute(
            sa_update(ChatModel).where(ChatModel.workspace_id == workspace_id).values(updated_at=when)
        )
        await session.commit()


async def _chat_ids(manager: SessionManager, workspace_id: str) -> set[str]:
    chats = await manager.chat_repository.list_chats(workspace_id=workspace_id, limit=100)
    return {chat.chat_id for chat in chats}


async def _rows_at(manager: SessionManager, root: Path) -> list[str]:
    rows = await manager.workspace_store.list(include_internal=True)
    return [row.id for row in rows if row.workspace_root == str(root)]


async def _fold(manager: SessionManager) -> int:
    return await fold_duplicate_workspaces(manager.workspace_store, _data_root(manager))


# ---------------------------------------------------------------------------
# Registration resolves by folder
# ---------------------------------------------------------------------------


async def test_a_new_key_for_the_same_folder_keeps_the_workspace(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    before = await store.upsert(str(project), workspace_key=LEGACY_KEY)

    after = await store.upsert(str(project), workspace_key=CURRENT_KEY)

    assert after.id == before.id
    assert after.workspace_key == CURRENT_KEY
    assert await _rows_at(manager, project) == [before.id]


async def test_every_client_of_a_folder_shares_its_workspace(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    desktop = await store.upsert(str(project), workspace_key=f"local://{project}")

    cli = await store.upsert(str(project), workspace_key=str(project))
    keyless = await store.upsert(str(project))

    assert cli.id == desktop.id == keyless.id
    assert keyless.workspace_key == str(project)


async def test_internal_keys_keep_their_own_rows_beside_the_project(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    internal = await store.upsert(str(project), workspace_key="cairnly-internal:mr-cache:1")
    workspace = await store.upsert(str(project), workspace_key=CURRENT_KEY)

    assert workspace.id != internal.id
    assert (await store.upsert(str(project), workspace_key="cairnly-internal:mr-cache:1")).id == internal.id
    assert (await store.upsert(str(project), workspace_key=LEGACY_KEY)).id == workspace.id
    assert (await store.get(internal.id)).workspace_key == "cairnly-internal:mr-cache:1"


async def test_until_folded_a_folder_resolves_to_its_exact_key_then_the_newest(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    older = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    newer = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)

    assert (await store.upsert(str(project), workspace_key=LEGACY_KEY)).id == older
    # LEGACY_KEY just touched the older row, so it is now the newest.
    assert (await store.upsert(str(project), workspace_key="ssh://dev@devbox:22/x")).id == older
    assert (await store.upsert(str(project), workspace_key=CURRENT_KEY)).id == newer


# ---------------------------------------------------------------------------
# Startup folds the duplicates key-decided identity left behind
# ---------------------------------------------------------------------------


async def test_startup_folds_the_old_row_into_the_one_in_use(
    manager: SessionManager, project: Path
) -> None:
    data_root = _data_root(manager)
    legacy = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    old_chat = await _seed_chat(manager, legacy, "Old work")
    await manager.chat_repository.archive_chat(await _seed_chat(manager, legacy, "Binned"))
    old_updated_at = (await manager.store.get_chat_by_id(old_chat)).updated_at
    MarkdownMemoryStore(workspace_memory_dir(data_root, legacy)).write_entry(
        name="build quirks", description="How it builds", type="project", body="Use make."
    )
    merge_project_settings(data_root, legacy, {"label": "Old label", "pinned": True})
    await manager.recovery_store.create(
        RecoveryCheckpoint(
            request_id="request-1",
            chat_id=old_chat,
            workspace_id=legacy,
            user_message_id="user-message-1",
            llm_id="model-1",
            history_revision="revision-1",
            payload={"messages": []},
        )
    )
    # The twin the Spaces release minted, which the client has used since.
    twin = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    new_chat = await _seed_chat(manager, twin, "New work")
    merge_project_settings(data_root, twin, {"label": "New label"})

    assert await _fold(manager) == 1

    assert await _rows_at(manager, project) == [twin]
    assert await _chat_ids(manager, twin) == {old_chat, new_chat}
    archived = await manager.chat_repository.list_archived_chats(workspace_ids=[twin])
    assert len(archived) == 1
    # Refiling keeps each chat's own date, so the sidebar order is unchanged.
    assert (await manager.store.get_chat_by_id(old_chat)).updated_at == old_updated_at

    moved = chat_dir(data_root, twin, old_chat)
    assert not chat_dir(data_root, legacy, old_chat).exists()
    assert json.loads((moved / "meta.json").read_text())["workspace_id"] == twin
    manifest = json.loads((moved / "scratchpad" / "manifest.json").read_text())
    assert manifest["workspace_id"] == twin
    history = await manager.message_store.read_ui_history(workspace_id=twin, chat_id=old_chat)
    assert "Old work?" in json.dumps(history)

    memory = MarkdownMemoryStore(workspace_memory_dir(data_root, twin))
    assert memory.list_entry_slugs() == ["build_quirks"]
    assert "build quirks" in memory.read_index()
    settings = read_project_settings(data_root, twin)
    assert settings["label"] == "New label"
    assert settings["pinned"] is True

    checkpoint = await manager.recovery_store.get(old_chat)
    assert checkpoint is not None and checkpoint.workspace_id == twin

    assert await _fold(manager) == 0


async def test_a_fold_interrupted_after_moving_folders_finishes_next_startup(
    manager: SessionManager, project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = manager.workspace_store
    data_root = _data_root(manager)
    legacy = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    old_chat = await _seed_chat(manager, legacy, "Old work")
    await _last_chatted(manager, legacy, EARLIER)
    twin = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)

    async def crash(source_id: str, target_id: str) -> int:
        raise RuntimeError("runtime stopped")

    with monkeypatch.context() as patch:
        patch.setattr(store, "fold_into", crash)
        assert await _fold(manager) == 0
    # Folders moved, index not: the old row is still there to retry.
    assert chat_dir(data_root, twin, old_chat).is_dir()
    assert await _chat_ids(manager, legacy) == {old_chat}

    assert await _fold(manager) == 1
    assert await _chat_ids(manager, twin) == {old_chat}
    assert not workspace_dir(data_root, legacy).exists()


async def test_folders_with_worktree_rows_are_left_alone(
    manager: SessionManager, project: Path
) -> None:
    await _registered_by_key(
        manager, project, "worktree-key", accessed=EARLIER, worktree={"repository": "r"}
    )
    await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)

    assert await _fold(manager) == 0
    assert len(await _rows_at(manager, project)) == 2


async def test_unresolved_scratchpad_claims_leave_the_row_for_later(
    manager: SessionManager, project: Path
) -> None:
    legacy = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    await _seed_chat(manager, legacy, "Old work")
    await _last_chatted(manager, legacy, EARLIER)
    await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    journal = (
        workspace_dir(_data_root(manager), legacy)
        / "scratchpad/drafts/draft_0123456789ab/transactions/claim_0123456789ab.json"
    )
    journal.parent.mkdir(parents=True)
    journal.write_text("{}")

    assert await _fold(manager) == 0
    assert legacy in await _rows_at(manager, project)


def test_a_chat_with_folders_in_both_workspaces_is_left_for_a_person(tmp_path: Path) -> None:
    for workspace_id in ("ws_old", "ws_new"):
        (tmp_path / "workspaces" / workspace_id / "chats" / "chat_1").mkdir(parents=True)

    with pytest.raises(merge.WorkspaceMergeError):
        merge._move_chat_folders(tmp_path, "ws_old", "ws_new", ["chat_1"])

# ---------------------------------------------------------------------------
# Issue #335: the ID a client holds keeps working after a fold
# ---------------------------------------------------------------------------


async def test_the_row_being_chatted_in_survives_a_later_registration(
    manager: SessionManager, project: Path
) -> None:
    # The user works in one row all day; another client registers the folder
    # afterwards. Registration time alone would fold the user's row away.
    in_use = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    registered_later = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    chat = await _seed_chat(manager, in_use, "Today's work")

    assert await _fold(manager) == 1

    assert await _rows_at(manager, project) == [in_use]
    assert await _chat_ids(manager, in_use) == {chat}
    assert await manager.workspace_store.moved_to(registered_later) == in_use


async def test_a_folded_id_forwards_to_where_its_chats_went(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    legacy = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    old_chat = await _seed_chat(manager, legacy, "Old work")
    twin = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    await _seed_chat(manager, twin, "New work")

    assert await _fold(manager) == 1

    assert await store.moved_to(legacy) == twin
    assert old_chat in await _chat_ids(manager, twin)
    # A live ID and an ID that never existed have nowhere to forward to.
    assert await store.moved_to(twin) is None
    assert await store.moved_to("ws_unknown") is None


async def test_forwarding_follows_repeated_folds_and_stops_at_a_removed_workspace(
    manager: SessionManager, project: Path
) -> None:
    store = manager.workspace_store
    first = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    second = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    assert await _fold(manager) == 1  # first -> second
    third = await _registered_by_key(
        manager, project, "local:///project", accessed="2026-10-09T00:00:00+00:00"
    )
    assert await _fold(manager) == 1  # second -> third

    assert await store.moved_to(first) == third
    assert await store.moved_to(second) == third

    await store.delete(third)
    assert await store.moved_to(first) is None
    # Nothing is left forwarding to the removed workspace.
    async with manager.session_factory() as session:
        aliases = (await session.execute(select(WorkspaceAliasModel))).scalars().all()
    assert aliases == []


async def test_the_survivor_is_chosen_by_time_not_by_how_the_time_is_written(
    manager: SessionManager, project: Path
) -> None:
    # A chat restored from disk keeps the offset it was written with.
    # 01:00 at +08:00 on the 7th is 17:00 UTC on the 6th: earlier than the
    # other row's registration at 20:00 UTC, though it sorts later as text.
    restored = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    await _seed_chat(manager, restored, "Restored work")
    await _last_chatted(manager, restored, "2026-10-07T01:00:00+08:00")
    registered = await _registered_by_key(
        manager, project, CURRENT_KEY, accessed="2026-10-06T20:00:00Z"
    )

    assert await _fold(manager) == 1

    assert await _rows_at(manager, project) == [registered]
    assert await manager.workspace_store.moved_to(restored) == registered


async def test_listing_chats_for_a_folded_id_says_where_they_went(
    manager: SessionManager, project: Path
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from local_runtime.deps import RequireWorkspace, get_workspace_store
    from local_runtime.errors import install_error_handlers

    legacy = await _registered_by_key(manager, project, LEGACY_KEY, accessed=EARLIER)
    twin = await _registered_by_key(manager, project, CURRENT_KEY, accessed=LATER)
    assert await _fold(manager) == 1

    app = FastAPI()
    install_error_handlers(app)

    @app.get("/api/workspaces/{workspace_id}/chats", dependencies=[RequireWorkspace])
    async def chats(workspace_id: str) -> list[str]:
        return [workspace_id]

    app.dependency_overrides[get_workspace_store] = lambda: manager.workspace_store
    with TestClient(app) as client:
        moved = client.get(f"/api/workspaces/{legacy}/chats")
        unknown = client.get("/api/workspaces/ws_unknown/chats")
        live = client.get(f"/api/workspaces/{twin}/chats")

    # Not an empty list: that is what the sidebar rendered as "no chats".
    assert moved.status_code == 404
    assert moved.json()["code"] == "workspace_not_found"
    assert moved.json()["details"]["moved_to"] == twin
    assert unknown.status_code == 404
    assert unknown.json()["code"] == "workspace_not_found"
    assert "moved_to" not in unknown.json()["details"]
    assert live.status_code == 200 and live.json() == [twin]
