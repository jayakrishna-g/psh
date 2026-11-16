from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError, SessionManager
from local_runtime.manager.archives import (
    archive_state,
    register_workspace,
    workspace_archived,
    write_state,
)
from local_runtime.schemas.workspace import WorkspaceCreateRequest
from local_runtime.workspace.registry import _CacheEntry
from tests.manager.test_manager_review_regressions import worker


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.manager_thread.configure("test-user", enabled=True)
    await manager.manager_thread.ensure_session("test-user", llm_id="test-model")
    yield manager
    await manager.close_all()


class CachedResource:
    closed = False

    async def close(self):
        self.closed = True


async def test_dispose_waits_for_stopped_transport_slot_then_closes_workspace(runtime, tmp_path):
    project, chat = await worker(runtime, tmp_path)
    resource = CachedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    slots = {chat["chat_id"]}
    checked = asyncio.Event()

    def active():
        checked.set()
        return set(slots)

    runtime.active_prompt_chat_ids = active
    disposing = asyncio.create_task(runtime.quiesce_workspace(project["id"], user_id="test-user", timeout=2))
    try:
        await asyncio.wait_for(checked.wait(), 2)
        slots.clear()
        await disposing
        assert resource.closed, "A successful dispose must release idle MCP/workspace resources after Stop drains"
        assert await runtime.workspace_registry.get(project["id"]) is None
    finally:
        slots.clear()
        await asyncio.gather(disposing, return_exceptions=True)


async def test_dispose_reports_timeout_instead_of_success_while_own_slot_remains(runtime, tmp_path):
    project, chat = await worker(runtime, tmp_path)
    resource = CachedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    runtime.active_prompt_chat_ids = lambda: {chat["chat_id"]}
    with pytest.raises(TimeoutError):
        await runtime.quiesce_workspace(project["id"], user_id="test-user", timeout=0.01)
    assert not resource.closed


async def test_forced_dispose_closes_a_turn_still_starting_instead_of_timing_out(runtime, tmp_path):
    """A turn admitted just before removal can still be connecting MCP servers
    with no turn task to stop. Closing its agent means it cannot start, so a
    forced removal must succeed rather than report a 409 timeout."""
    project, chat = await worker(runtime, tmp_path)
    resource = CachedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    agent = await runtime._get_or_build_agent(chat["chat_id"])
    assert agent.current_turn_task is None
    async with runtime._reserve_chat_turn(chat["chat_id"]):
        await runtime.quiesce_workspace(project["id"], force=True, user_id="test-user", timeout=0.05)
        assert runtime.chat_agents.get(chat["chat_id"]) is None
        assert resource.closed


async def test_deleted_unadmitted_slot_does_not_pin_unrelated_workspace_resources(runtime, tmp_path):
    project, _ = await worker(runtime, tmp_path)
    resource = CachedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    runtime.active_prompt_chat_ids = lambda: {"deleted-chat-with-no-agent-or-reservation"}
    await runtime.quiesce_workspace(project["id"], user_id="test-user", timeout=0.01)
    assert resource.closed


async def test_deleted_admitted_chat_retains_only_its_original_workspace_until_release(runtime, tmp_path):
    from local_runtime.persistence.sql.models import ChatModel

    project, chat = await worker(runtime, tmp_path)
    resource = CachedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    async with runtime._reserve_chat_turn(chat["chat_id"]):
        async with runtime.session_factory() as session:
            await session.delete(await session.get(ChatModel, chat["chat_id"]))
            await session.commit()
        with pytest.raises(ActiveWorkspaceAgentsError):
            await runtime.quiesce_workspace(project["id"], user_id="test-user", timeout=0.01)
        assert not resource.closed
    await runtime.quiesce_workspace(project["id"], user_id="test-user", timeout=0.01)
    assert resource.closed


async def test_interrupted_removal_is_discoverable_and_restorable_after_restart(
    runtime, tmp_path, tmp_db, tmp_session_factory, runtime_settings,
):
    project, chat = await worker(runtime, tmp_path)
    row = await runtime.workspace_store.get(project["id"])
    retained_file = tmp_path / "project" / "keep.txt"
    retained_file.write_text("user work")
    await runtime.message_store.append_user_turn(
        workspace_id=row.id, chat_id=chat["chat_id"], content="Keep this history",
    )
    # The first transaction in removal committed, then the process exited
    # before it could finish the archive or roll the transaction back.
    await write_state(runtime.manager_thread, "test-user", row, True, retiring=True)
    restarted = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    try:
        assert await workspace_archived(restarted, "test-user", row.id)
        archives = await restarted.manager_thread.archives("test-user")
        assert [item["id"] for item in archives["workspaces"]] == [row.id]
        changes = await restarted.manager_thread.navigation_changes("test-user")
        assert [item["deleted"] for item in changes if item["id"] == row.id] == [True]
        with pytest.raises(PermissionError, match="Workspace is archived"):
            async with restarted._reserve_chat_turn(chat["chat_id"]):
                pytest.fail("An interrupted removal cannot silently restart its workers")
        state = await archive_state(restarted.manager_thread, "test-user", row.id)
        restored = await register_workspace(restarted.manager_thread, "test-user", WorkspaceCreateRequest(
            workspace_root=row.workspace_root, workspace_key=row.workspace_key,
            restore_archived=True, expected_archive_updated_at=state["updated_at"],
        ))
        assert restored.id == row.id
        assert not await workspace_archived(restarted, "test-user", row.id)
        assert retained_file.read_text() == "user work"
        history = await restarted.message_store.read_ui_history(workspace_id=row.id, chat_id=chat["chat_id"])
        assert "Keep this history" in str(history)
    finally:
        await restarted.close_all()


async def test_foreign_turn_admitted_during_stop_retains_shared_resources(runtime, tmp_path, monkeypatch):
    project, own = await worker(runtime, tmp_path)
    foreign = await runtime.store.create_chat(user_id="other-user", workspace_id=project["id"])
    actor = ["test-user"]

    async def identity(**_kwargs):
        return actor[0], None

    monkeypatch.setattr(runtime.auth, "effective_identity", identity)

    class SharedResource:
        closed = False

        async def close(self):
            self.closed = True

    resource = SharedResource()
    runtime.workspace_registry._cache[project["id"]] = _CacheEntry(workspace=resource)
    own_turn = asyncio.get_running_loop().create_future()
    foreign_started, release_foreign = asyncio.Event(), asyncio.Event()
    live_agents = {}
    foreign_task = None

    async def foreign_turn():
        async with runtime._reserve_chat_turn(foreign.chat_id):
            live_agents[foreign.chat_id] = SimpleNamespace(
                chat_id=foreign.chat_id, workspace_id=project["id"],
                current_turn_task=asyncio.current_task(), workspace=resource,
            )
            foreign_started.set()
            await release_foreign.wait()

    async def stop():
        nonlocal foreign_task
        actor[0] = "other-user"
        foreign_task = asyncio.create_task(foreign_turn())
        await asyncio.wait_for(foreign_started.wait(), 2)
        own_turn.set_result(None)
        return True

    live_agents[own["chat_id"]] = SimpleNamespace(
        chat_id=own["chat_id"], workspace_id=project["id"], current_turn_task=own_turn, request_stop=stop,
    )
    monkeypatch.setattr(runtime.chat_agents, "active_chat_ids", lambda: list(live_agents))
    monkeypatch.setattr(runtime.chat_agents, "get", live_agents.get)
    original_close = runtime.chat_agents.close

    async def close(chat_id):
        if chat_id in live_agents:
            live_agents.pop(chat_id)
        else:
            await original_close(chat_id)

    monkeypatch.setattr(runtime.chat_agents, "close", close)
    try:
        await runtime.quiesce_workspace(project["id"], force=True, user_id="test-user")
        assert foreign.chat_id in runtime.workspace_pending_chat_ids()
        assert foreign.chat_id in live_agents
        assert await runtime.workspace_registry.get(project["id"]) is resource
        assert not resource.closed
    finally:
        release_foreign.set()
        if foreign_task is not None:
            await foreign_task


async def test_disabling_coordinator_stops_the_index_pass_and_reenabling_resumes_it(
    runtime, tmp_path, monkeypatch,
):
    project, first = await worker(runtime, tmp_path)
    second = await runtime.manager_thread.create_chat("test-user", project["id"], title="Second")
    for chat in (first, second):
        await runtime.message_store.append_user_turn(
            workspace_id=project["id"], chat_id=chat["chat_id"], content="index this",
        )
    index = runtime.chat_context_index
    entered, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
    reads, after_disable = [], []
    original_read = runtime.message_store.read_ui_history
    original_refresh = index.refresh

    async def read(**kwargs):
        reads.append(kwargs["chat_id"])
        if len(reads) == 1:
            entered.set()
            await release.wait()
        elif not await index.enabled("test-user"):
            after_disable.append(kwargs["chat_id"])
        return await original_read(**kwargs)

    async def refresh(*args, **kwargs):
        try:
            return await original_refresh(*args, **kwargs)
        finally:
            finished.set()

    monkeypatch.setattr(runtime.message_store, "read_ui_history", read)
    monkeypatch.setattr(index, "refresh", refresh)
    index.request_refresh("test-user")
    try:
        await asyncio.wait_for(entered.wait(), 3)
        await runtime.manager_thread.configure("test-user", enabled=False)
        release.set()
        await asyncio.wait_for(finished.wait(), 3)
        assert after_disable == []
        finished.clear()
        await runtime.manager_thread.configure("test-user", enabled=True)
        await asyncio.wait_for(finished.wait(), 3)
        assert set(await index.search_chat_ids("test-user", "index this")) == {
            first["chat_id"], second["chat_id"],
        }
    finally:
        release.set()
        await index.close()
