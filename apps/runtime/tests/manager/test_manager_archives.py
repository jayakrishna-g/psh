from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager.service import ManagerService


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await runtime.manager_thread.configure("test-user", enabled=True)
    await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    yield runtime
    await runtime.close_all()


async def project(runtime, tmp_path):
    return await runtime.manager_thread.create_workspace("test-user", str(tmp_path / "project"), name="My project")


@pytest.mark.parametrize("chat_id, visible", [("managerXordinary", True), ("manager_reserved", False)])
async def test_archive_listing_uses_a_literal_manager_prefix(runtime, tmp_path, chat_id, visible):
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    await runtime.store.create_chat(user_id="test-user", workspace_id=workspace.id, chat_id=chat_id, status="archived")
    found = await runtime.manager_thread.archives("test-user")
    assert (chat_id in {chat["chat_id"] for chat in found["chats"]}) is visible


async def test_project_archive_keeps_registration_and_both_chat_statuses_across_restart(runtime, tmp_path):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    active = await service.create_chat("test-user", workspace["id"], title="Active worker")
    archived = await service.create_chat("test-user", workspace["id"], title="Archived worker")
    for chat in (active, archived):
        await runtime.message_store.append_user_turn(
            workspace_id=workspace["id"], chat_id=chat["chat_id"], content="Evidence to keep",
        )
    await runtime.chat_repository.archive_chat(archived["chat_id"], user_id="test-user")
    segments = [(row.chat_id, row.seq, row.path, row.is_active) for row in await runtime.message_store.list_segments(chat_id=active["chat_id"])]
    history = await runtime.message_store.read_ui_history(workspace_id=workspace["id"], chat_id=active["chat_id"])
    root = tmp_path / "project"
    (root / "untracked.txt").write_text("unfinished work")
    await service.context_index.refresh("test-user")
    assert (await service.search_chats("test-user", "Evidence"))["matches"]

    result = await service.archive_workspace("test-user", workspace["id"], action_id="archive-project")
    assert result["archived"] is True
    assert (await runtime.workspace_store.get(workspace["id"])).workspace_root == str(root)
    assert (await runtime.store.get_chat_by_id(active["chat_id"])).status == "active"
    assert (await runtime.store.get_chat_by_id(archived["chat_id"])).status == "archived"
    assert [(row.chat_id, row.seq, row.path, row.is_active) for row in await runtime.message_store.list_segments(chat_id=active["chat_id"])] == segments
    assert (await service.overview("test-user"))["workspaces"] == []
    assert (await service.search_chats("test-user", "Evidence"))["matches"] == []
    with pytest.raises(PermissionError, match="archived"):
        await service.create_chat("test-user", workspace["id"])
    with pytest.raises(PermissionError, match="archived"):
        await service.read_chat("test-user", active["chat_id"])

    restarted = ManagerService(runtime)
    changes = await restarted.navigation_changes("test-user")
    assert changes[0]["deleted"] is True
    assert await restarted.archive_workspace("test-user", workspace["id"], action_id="archive-project") == result
    assert await restarted.navigation_changes("test-user") == changes
    assert (await restarted.archives("test-user"))["workspaces"][0]["id"] == workspace["id"]
    await restarted.restore_workspace("test-user", workspace["id"], action_id="restore-project")
    assert (await restarted.overview("test-user"))["chats"][0]["chat_id"] == active["chat_id"]
    assert (await runtime.store.get_chat_by_id(archived["chat_id"])).status == "archived"
    assert await runtime.message_store.read_ui_history(workspace_id=workspace["id"], chat_id=active["chat_id"]) == history
    assert (root / "untracked.txt").read_text() == "unfinished work"
    assert (await restarted.navigation_changes("test-user"))[0]["deleted"] is False


async def test_chat_restore_uses_same_history_and_requires_restored_project(runtime, tmp_path):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    chat = await service.create_chat("test-user", workspace["id"], title="Release review")
    await runtime.message_store.append_user_turn(workspace_id=workspace["id"], chat_id=chat["chat_id"], content="Keep the release notes")
    await service.archive_chat("test-user", chat["chat_id"], action_id="archive-chat")
    page = await service.archives("test-user", query="Release")
    assert [item["chat_id"] for item in page["chats"]] == [chat["chat_id"]]
    await service.archive_workspace("test-user", workspace["id"])
    with pytest.raises(PermissionError, match="archived"):
        await service.restore_chat("test-user", chat["chat_id"])
    await service.restore_workspace("test-user", workspace["id"])
    restored = await service.restore_chat("test-user", chat["chat_id"], action_id="restore-chat")
    assert restored["chat_id"] == chat["chat_id"]
    assert "Keep the release notes" in str((await service.read_chat("test-user", chat["chat_id"]))["messages"])
    assert (await service.archives("test-user"))["chats"] == []
    assert await service.restore_chat("test-user", chat["chat_id"], action_id="restore-chat") == restored


async def test_archive_rechecks_identity_after_quiesce_before_saving_marker(runtime, tmp_path, monkeypatch):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    quiesce = runtime.quiesce_workspace

    async def switched(*args, **kwargs):
        result = await quiesce(*args, **kwargs)
        runtime.settings.default_user_id = "other-user"
        return result

    monkeypatch.setattr(runtime, "quiesce_workspace", switched)
    with pytest.raises(PermissionError, match="different"):
        await service.archive_workspace("test-user", workspace["id"])
    runtime.settings.default_user_id = "test-user"
    assert workspace["id"] not in await service.archived_workspace_ids("test-user")
    assert (await service.overview("test-user"))["workspaces"][0]["id"] == workspace["id"]


async def test_manager_archive_rechecks_enabled_after_quiesce(runtime, tmp_path, monkeypatch):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    quiesce = runtime.quiesce_workspace

    async def disabled(*args, **kwargs):
        result = await quiesce(*args, **kwargs)
        await service.configure("test-user", enabled=False)
        return result

    monkeypatch.setattr(runtime, "quiesce_workspace", disabled)
    async with asyncio.timeout(3):
        with pytest.raises(PermissionError, match="disabled"):
            await service.archive_workspace("test-user", workspace["id"])
    assert workspace["id"] not in await service.archived_workspace_ids("test-user")


async def test_background_work_blocks_archive_without_changing_visibility(runtime, tmp_path, monkeypatch):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    worker = await service.create_chat("test-user", workspace["id"])
    agent = await runtime._get_or_build_agent(worker["chat_id"])
    monkeypatch.setattr(agent, "running_background_count", lambda: 1)
    for operation, target in ((service.archive_workspace, workspace["id"]), (service.archive_chat, worker["chat_id"])):
        with pytest.raises(ValueError, match="background"):
            await operation("test-user", target)
    assert workspace["id"] not in await service.archived_workspace_ids("test-user")
    assert (await runtime.store.get_chat_by_id(worker["chat_id"])).status == "active"


async def test_archive_rechecks_new_chat_queue_after_quiesce(runtime, tmp_path, tmp_session_factory, monkeypatch):
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    quiesce = runtime.quiesce_workspace
    queue = SqlitePromptQueueStore(tmp_session_factory)

    async def newly_queued(*args, **kwargs):
        result = await quiesce(*args, **kwargs)
        # An independently registered chat can appear while quiescence awaits.
        chat = await runtime.store.create_chat(user_id="test-user", workspace_id=workspace["id"])
        await queue.enqueue(PromptMessage(chat_id=chat.chat_id, prompt="New pending work", enqueue=True))
        return result

    monkeypatch.setattr(runtime, "quiesce_workspace", newly_queued)
    with pytest.raises(ValueError, match="queued"):
        await service.archive_workspace("test-user", workspace["id"])
    assert workspace["id"] not in await service.archived_workspace_ids("test-user")


async def test_interrupted_archive_receipt_preserves_committed_marker_for_review(runtime, tmp_path, monkeypatch):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    sync = service.sync_workspace_archive

    async def interrupted(*args, **kwargs):
        await sync(*args, **kwargs)
        raise asyncio.CancelledError()

    monkeypatch.setattr(service, "sync_workspace_archive", interrupted)
    with pytest.raises(asyncio.CancelledError):
        await service.archive_workspace("test-user", workspace["id"], action_id="uncertain-archive")
    restarted = ManagerService(runtime)
    assert workspace["id"] in await restarted.archived_workspace_ids("test-user")
    with pytest.raises(ValueError, match="needs review"):
        await restarted.archive_workspace("test-user", workspace["id"], action_id="uncertain-archive")
    receipt = next(item for item in (await restarted.list_actions("test-user"))["actions"] if item["action_id"] == "uncertain-archive")
    assert receipt["state"] == "needs_review"
    await restarted.restore_workspace("test-user", workspace["id"])
    assert workspace["id"] not in await restarted.archived_workspace_ids("test-user")


async def test_missing_folder_does_not_restore_or_clear_archive_marker(runtime, tmp_path):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    await service.archive_workspace("test-user", workspace["id"])
    (tmp_path / "project").rmdir()
    with pytest.raises(ValueError, match="folder"):
        await service.restore_workspace("test-user", workspace["id"])
    assert workspace["id"] in await service.archived_workspace_ids("test-user")


async def test_desktop_archive_and_registration_restore_work_when_coordinator_disabled(runtime, tmp_path):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.manager.http_router import router as manager_router
    from local_runtime.workspace.http_router import router

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    worker = await service.create_chat("test-user", workspace["id"])
    await service.configure("test-user", enabled=False)
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    app.include_router(manager_router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        archive = await client.post(f"/api/workspaces/{workspace['id']}/archive-state", json={"archived": True})
        assert archive.status_code == 200
        navigation = await client.get("/api/manager/navigation")
        assert navigation.status_code == 200
        assert navigation.json()[0]["deleted"] is True
        assert workspace["id"] in await service.archived_workspace_ids("test-user")
        row = await runtime.workspace_store.get(workspace["id"])
        state = (await client.get(f"/api/workspaces/{workspace['id']}/archive-state")).json()
        restored = await client.post("/api/workspaces", json={"workspace_root": row.workspace_root, "workspace_key": row.workspace_key,
                                                            "restore_archived": True, "expected_archive_updated_at": state["updated_at"]})
        assert restored.status_code == 200
        assert restored.json()["workspace_id"] == workspace["id"]
        assert workspace["id"] not in await service.archived_workspace_ids("test-user")
        assert (await runtime.store.get_chat_by_id(worker["chat_id"])).status == "active"
        invalid = await client.post(f"/api/workspaces/{workspace['id']}/archive-state", json={"archived": "yes"})
        assert invalid.status_code == 422


async def test_archival_refuses_foreign_and_internal_targets_and_hides_archived_foreign_chats(runtime, tmp_path):
    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    foreign = await runtime.store.create_chat(user_id="other-user", workspace_id=workspace["id"], title="Private")
    await runtime.chat_repository.archive_chat(foreign.chat_id, user_id="other-user")
    own = await service.ensure_session("test-user", llm_id="test-model")
    for workspace_id in (workspace["id"], own["workspace_id"]):
        with pytest.raises(PermissionError):
            await service.archive_workspace("test-user", workspace_id)
    with pytest.raises(PermissionError):
        await service.restore_chat("test-user", foreign.chat_id)
    assert (await service.archives("test-user"))["chats"] == []
    assert await service.archived_workspace_ids("test-user") == set()


async def test_normal_registration_does_not_overwrite_archived_shared_config(runtime, tmp_path):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.workspace.http_router import router

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    await service.archive_workspace("test-user", workspace["id"])
    await runtime.store.create_chat(user_id="other-user", workspace_id=workspace["id"])
    original = await runtime.workspace_store.get(workspace["id"])
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        response = await client.post("/api/workspaces", json={
            "workspace_root": original.workspace_root, "workspace_key": original.workspace_key,
            "cwd": str(tmp_path), "client_context": {"label": "Overwrite"}, "mcp_config_path": "replacement.json",
        })
        assert response.status_code == 409
    after = await runtime.workspace_store.get(workspace["id"])
    assert after.cwd == original.cwd
    assert after.client_context == original.client_context
    assert after.mcp_config_path == original.mcp_config_path
    assert workspace["id"] in await service.archived_workspace_ids("test-user")


@pytest.mark.parametrize("host_client", ["cli", "vscode"])
@pytest.mark.parametrize("enabled", [True, False])
async def test_other_clients_explicitly_reopen_desktop_removed_project(runtime, tmp_path, host_client, enabled):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.workspace.http_router import router

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    original = await runtime.chat_repository.create_chat(workspace_id=workspace["id"], title="Keep this chat")
    await runtime.message_store.append_user_turn(workspace_id=workspace["id"], chat_id=original.chat_id, content="Keep history")
    await service.configure("test-user", enabled=enabled)
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    body = {
        "workspace_root": str(tmp_path / "project"), "workspace_key": str(tmp_path / "project"),
        "client_context": {"host_client": host_client},
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        removed = await client.post(f"/api/workspaces/{workspace['id']}/archive-state", json={"archived": True, "stop_workers": True})
        assert removed.status_code == 200, removed.text
        passive = await client.post("/api/workspaces", json=body)
        assert passive.status_code == 409, "Passive reconnect must not undo the user's removal"
        reopened = await client.post("/api/workspaces", json={**body, "restore_archived": True})
        assert reopened.status_code == 200, reopened.text
        assert reopened.json()["workspace_id"] == workspace["id"]
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace["id"])
    async with runtime._reserve_chat_turn(chat.chat_id):
        assert chat.chat_id in runtime.workspace_pending_chat_ids()
    assert "Keep history" in str(await runtime.message_store.read_ui_history(workspace_id=workspace["id"], chat_id=original.chat_id))


@pytest.mark.parametrize("initially_archived", [True, False])
async def test_registration_restore_rejects_newer_archive_intent(runtime, tmp_path, initially_archived):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.workspace.http_router import router

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    if initially_archived:
        await service.archive_workspace("test-user", workspace["id"])
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        state = await client.get(f"/api/workspaces/{workspace['id']}/archive-state")
        assert state.status_code == 200
        assert state.json()["archived"] is initially_archived
        revision = state.json()["updated_at"]
        assert (revision is not None) is initially_archived
        # A newer explicit archive also supersedes an already pending restore.
        await service.sync_workspace_archive("test-user", workspace["id"], archived=True)
        original = await runtime.workspace_store.get(workspace["id"])
        response = await client.post("/api/workspaces", json={
            "workspace_root": original.workspace_root, "workspace_key": original.workspace_key,
            "cwd": str(tmp_path), "expected_archive_updated_at": revision,
            "restore_archived": True,
        })
        assert response.status_code == 409
        assert (await runtime.workspace_store.get(workspace["id"])).cwd == original.cwd
        assert workspace["id"] in await service.archived_workspace_ids("test-user")
        latest = (await client.get(f"/api/workspaces/{workspace['id']}/archive-state")).json()["updated_at"]
        accepted = await client.post("/api/workspaces", json={
            "workspace_root": original.workspace_root, "workspace_key": original.workspace_key,
            "expected_archive_updated_at": latest,
            "restore_archived": True,
        })
        assert accepted.status_code == 200
        assert workspace["id"] not in await service.archived_workspace_ids("test-user")


async def test_archive_pages_are_bounded_and_searchable(runtime, tmp_path):
    service = runtime.manager_thread
    for number in range(3):
        workspace = await service.create_workspace("test-user", str(tmp_path / str(number)), name=f"Project {number}")
        await service.archive_workspace("test-user", workspace["id"])
    first = await service.archives("test-user", limit=2)
    second = await service.archives("test-user", limit=2, offset=first["next_workspace_offset"])
    assert len(first["workspaces"]) == 2
    assert len(second["workspaces"]) == 1
    assert second["next_workspace_offset"] is None
    assert len((await service.archives("test-user", query="Project 1"))["workspaces"]) == 1
    with pytest.raises(ValueError):
        await service.archives("test-user", limit=101)


async def test_created_worktree_inherits_settings_and_dirty_checkout_survives_archive(runtime, tmp_path):
    import subprocess

    from local_runtime.git.service import GitError
    from local_runtime.workspace.project_settings import (
        merge_project_settings,
        read_project_settings,
    )

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    root = tmp_path / "project"

    def git(cwd, *args):
        return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", str(cwd), *args],
                              check=True, capture_output=True, text=True).stdout.strip()

    git(root, "init", "-b", "main")
    (root / "tracked.txt").write_text("base")
    (root / ".gitignore").write_text("ignored.txt\n")
    git(root, "add", ".")
    git(root, "commit", "-m", "Initial")
    original_head = git(root, "rev-parse", "HEAD")
    git(root, "branch", "existing-worker")
    merge_project_settings(runtime.settings.resolved_data_dir, workspace["id"], {"label": "Main", "appearance": {"color": "teal"}, "defaults": {"review": True}})
    with pytest.raises(GitError, match="already exists"):
        await service.create_worktree("test-user", workspace["id"], name="Existing", branch="existing-worker", location=str(tmp_path / "rejected"))
    result = await service.create_worktree("test-user", workspace["id"], name="Worker tree", branch="existing-worker",
                                         allow_existing_branch=True, location=str(tmp_path / "worker"), action_id="create-tree")
    worktree_id = result["workspaceId"]
    settings = read_project_settings(runtime.settings.resolved_data_dir, worktree_id)
    assert settings["appearance"] == {"color": "teal"}
    assert settings["defaults"] == {"review": True}
    assert "label" not in settings
    tree = tmp_path / "worker"
    assert git(tree, "rev-parse", "HEAD") == original_head
    (tree / "local-commit.txt").write_text("local commit")
    git(tree, "add", "local-commit.txt")
    git(tree, "commit", "-m", "Local worker commit")
    worker_head = git(tree, "rev-parse", "HEAD")
    (tree / "tracked.txt").write_text("staged")
    git(tree, "add", "tracked.txt")
    (tree / "tracked.txt").write_text("staged and unstaged")
    (tree / "untracked.txt").write_text("new work")
    (tree / "ignored.txt").write_text("keep ignored too")
    before = git(tree, "status", "--porcelain", "--ignored")
    await service.archive_workspace("test-user", worktree_id)
    await ManagerService(runtime).restore_workspace("test-user", worktree_id)
    assert git(tree, "status", "--porcelain", "--ignored") == before
    assert git(tree, "rev-parse", "HEAD") == worker_head
    assert git(tree, "branch", "--show-current") == "existing-worker"
    assert (tree / "ignored.txt").read_text() == "keep ignored too"
    assert (await runtime.workspace_store.get(worktree_id)).worktree["sourceWorkspaceId"] == workspace["id"]


async def test_restore_refuses_replaced_worktree_checkout_without_clearing_marker(runtime, tmp_path):
    import subprocess

    service = runtime.manager_thread
    workspace = await project(runtime, tmp_path)
    root = tmp_path / "project"

    def git(cwd, *args):
        return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", str(cwd), *args],
                              check=True, capture_output=True, text=True).stdout.strip()

    git(root, "init", "-b", "main")
    (root / "tracked.txt").write_text("original repository")
    git(root, "add", ".")
    git(root, "commit", "-m", "Initial")
    tree = tmp_path / "worker"
    created = await service.create_worktree("test-user", workspace["id"], name="Worker", branch="worker", location=str(tree))
    await service.archive_workspace("test-user", created["workspaceId"])
    (tree / ".git").unlink()
    git(tree, "init", "-b", "unrelated")
    with pytest.raises(ValueError, match="checkout|repository"):
        await service.restore_workspace("test-user", created["workspaceId"])
    assert created["workspaceId"] in await service.archived_workspace_ids("test-user")
    assert git(tree, "branch", "--show-current") == "unrelated"
