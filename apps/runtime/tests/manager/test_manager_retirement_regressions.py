from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.manager.archives import retire_workspace, workspace_archived
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.workspace.registry import _CacheEntry
from tests.manager.test_manager_archive_admission import runtime as runtime_fixture
from tests.manager.test_manager_archive_admission import worker
from zod_sdk.client.ws_protocol import PromptMessage

runtime = runtime_fixture


async def test_nonforced_removal_preserves_a_preparing_worker(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    agent = await runtime._get_or_build_agent(chat.chat_id)
    entered, release = asyncio.Event(), asyncio.Event()

    class Resource:
        closed = False

        async def close(self):
            self.closed = True

        def detach_chat_agent(self, _chat_id):
            pass

    resource = Resource()
    runtime.workspace_registry._cache[workspace.id] = _CacheEntry(workspace=resource)

    async def delayed_build():
        entered.set()
        await release.wait()
        agent.workspace_id = workspace.id
        agent.workspace = resource

    monkeypatch.setattr(agent, "_build", delayed_build)

    async def preparing_turn():
        async with runtime._reserve_chat_turn(chat.chat_id):
            await agent._ensure_built()

    preparing = asyncio.create_task(preparing_turn())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert agent.state == ChatLifecycleState.PREPARING
        assert agent.current_turn_task is None
        with pytest.raises(ActiveWorkspaceAgentsError):
            await retire_workspace(runtime.manager_thread, "test-user", workspace.id, force=False, timeout=0.05)
        assert runtime.chat_agents.get(chat.chat_id) is agent
        assert not resource.closed
        assert not await workspace_archived(runtime, "test-user", workspace.id)
        release.set()
        await asyncio.wait_for(preparing, 2)
        assert agent.state != ChatLifecycleState.CLOSED
    finally:
        release.set()
        await asyncio.gather(preparing, return_exceptions=True)


async def test_nonforced_removal_preserves_an_admitted_turn_before_agent_creation(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    async with runtime._reserve_chat_turn(chat.chat_id):
        with pytest.raises(ActiveWorkspaceAgentsError):
            await retire_workspace(runtime.manager_thread, "test-user", workspace.id, force=False, timeout=0)
        assert not await workspace_archived(runtime, "test-user", workspace.id)
        assert runtime.chat_agents.get(chat.chat_id) is None


async def test_nonforced_removal_cannot_make_a_running_hook_fail_admission(runtime, tmp_path, monkeypatch):
    from local_runtime.manager import archives

    workspace, chat = await worker(runtime, tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    write_state = archives.write_state
    quiesce = runtime.quiesce_workspace

    async def paused_hook(_chat_id, prompt):
        entered.set()
        await release.wait()
        return prompt

    async def publish_then_release(*args, **kwargs):
        state = await write_state(*args, **kwargs)
        if kwargs.get("retiring"):
            release.set()
        return state

    async def consume():
        return [event async for event in runtime.run_prompt(chat.chat_id, prompt="Keep my admitted request")]

    async def quiesce_after_hook(*args, **kwargs):
        await asyncio.wait_for(asyncio.gather(turn, return_exceptions=True), 5)
        return await quiesce(*args, **kwargs)

    monkeypatch.setattr(runtime, "_apply_user_prompt_submit_hooks", paused_hook)
    monkeypatch.setattr(archives, "write_state", publish_then_release)
    monkeypatch.setattr(runtime, "quiesce_workspace", quiesce_after_hook)
    turn = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        with pytest.raises(ActiveWorkspaceAgentsError):
            await retire_workspace(runtime.manager_thread, "test-user", workspace.id, force=False)
        assert not await workspace_archived(runtime, "test-user", workspace.id)
        release.set()
        await asyncio.wait_for(turn, 5)
        records = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id)
        assert any(row.get("content") == "Keep my admitted request" for row in load_for_ui(records, chat_id=chat.chat_id))
    finally:
        release.set()
        await asyncio.gather(turn, return_exceptions=True)


async def test_archived_queue_resume_does_not_execute_prompt_hooks(runtime, tmp_path, tmp_session_factory, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    runtime.active_prompt_chat_ids = lambda: set(server._active_chats)
    hook_calls = []

    async def observe_hook(chat_id, prompt):
        hook_calls.append(chat_id)
        return prompt

    monkeypatch.setattr(runtime, "_apply_user_prompt_submit_hooks", observe_hook)
    try:
        await server.prompt_queue_store.enqueue(PromptMessage(
            chat_id=chat.chat_id, prompt="Retained follow-up", enqueue=True,
        ))
        await runtime.manager_thread.sync_workspace_archive(
            "test-user", workspace.id, archived=True, stop_workers=True, force=True,
        )
        assert await server.resume_prompt_queue("desktop", chat.chat_id)
        await asyncio.wait_for(asyncio.gather(*list(server._background_tasks)), 5)
        assert hook_calls == []
        assert runtime.chat_agents.get(chat.chat_id) is None
        assert len(await server.prompt_queue_store.list(chat.chat_id)) == 1
    finally:
        await server.close()


async def test_admitted_prompt_still_runs_hooks_and_persists_the_transformed_prompt(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)

    async def transform_prompt(chat_id, prompt):
        return prompt + " with hook context"

    monkeypatch.setattr(runtime, "_apply_user_prompt_submit_hooks", transform_prompt)
    _ = [event async for event in runtime.run_prompt(chat.chat_id, prompt="Original request")]
    messages = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id)
    assert any(
        message.get("content") == "Original request with hook context"
        for message in load_for_ui(messages, chat_id=chat.chat_id)
    )


@pytest.mark.parametrize("hook_fails", [False, True])
async def test_account_switch_during_prompt_hook_cannot_start_old_users_chat(runtime, tmp_path, monkeypatch, hook_fails):
    workspace, chat = await worker(runtime, tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()

    async def paused_hook(_chat_id, prompt):
        entered.set()
        await release.wait()
        if hook_fails:
            raise ValueError("Hook failed after account switch")
        return prompt

    monkeypatch.setattr(runtime, "_apply_user_prompt_submit_hooks", paused_hook)

    async def consume():
        return [event async for event in runtime.run_prompt(chat.chat_id, prompt="Old account request")]

    turn = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        await runtime.auth.save_auth_payload({"session_token": "fixture-session", "user": {"id": "new-user"}})
        release.set()
        with pytest.raises(PermissionError, match="different authenticated user"):
            await asyncio.wait_for(turn, 5)
        assert runtime.chat_agents.get(chat.chat_id) is None
        assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    finally:
        release.set()
        await asyncio.gather(turn, return_exceptions=True)


async def test_account_switch_in_before_turn_cannot_execute_prompt_hooks(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    hooks = AsyncMock(side_effect=lambda _chat_id, prompt: prompt)
    monkeypatch.setattr(runtime, "_apply_user_prompt_submit_hooks", hooks)

    async def switch_account():
        await runtime.auth.save_auth_payload({
            "session_token": "fixture-session", "user": {"id": "new-user"},
        })

    with pytest.raises(PermissionError, match="different authenticated user"):
        _ = [event async for event in runtime.run_prompt(
            chat.chat_id, prompt="Old account request", before_turn=switch_account,
        )]
    hooks.assert_not_awaited()
    assert runtime.chat_agents.get(chat.chat_id) is None
    assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    assert not runtime.workspace_pending_chat_ids()
    assert not runtime._chat_admissions


async def test_archived_prompt_does_not_run_before_turn_callback(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    callback = AsyncMock()
    with pytest.raises(PermissionError, match="archived"):
        _ = [event async for event in runtime.run_prompt(
            chat.chat_id, prompt="Archived request", before_turn=callback,
        )]
    callback.assert_not_awaited()
    assert not runtime.workspace_pending_chat_ids()
    assert not runtime._chat_admissions


async def test_two_failed_removals_restore_the_last_committed_visibility(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    live_turn = asyncio.get_running_loop().create_future()
    runtime.chat_agents._agents[chat.chat_id] = SimpleNamespace(
        chat_id=chat.chat_id, workspace_id=workspace.id, current_turn_task=live_turn,
        request_stop=AsyncMock(return_value=True), close=AsyncMock(),
    )
    entered = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    original_quiesce = runtime.quiesce_workspace
    calls = 0

    async def ordered_quiesce(*args, **kwargs):
        nonlocal calls
        index = calls
        calls += 1
        entered[index].set()
        await release[index].wait()
        return await original_quiesce(*args, **{**kwargs, "timeout": 0})

    monkeypatch.setattr(runtime, "quiesce_workspace", ordered_quiesce)
    removals = []
    try:
        first = asyncio.create_task(retire_workspace(
            runtime.manager_thread, "test-user", workspace.id, force=True,
        ))
        removals.append(first)
        await asyncio.wait_for(entered[0].wait(), 2)
        second = asyncio.create_task(retire_workspace(
            runtime.manager_thread, "test-user", workspace.id, force=True,
        ))
        removals.append(second)
        # Old code reaches the second quiesce while the first marker is still
        # tentative. Serialized code waits until the first rollback completes.
        try:
            await asyncio.wait_for(entered[1].wait(), 0.1)
        except TimeoutError:
            pass
        release[0].set()
        first_result = (await asyncio.gather(first, return_exceptions=True))[0]
        await asyncio.wait_for(entered[1].wait(), 2)
        release[1].set()
        second_result = (await asyncio.gather(second, return_exceptions=True))[0]
        assert isinstance(first_result, TimeoutError)
        assert isinstance(second_result, TimeoutError)
        assert not await workspace_archived(runtime, "test-user", workspace.id)
        assert not runtime.workspace_retirement_in_progress("test-user", workspace.id)
        assert not live_turn.done()
    finally:
        for barrier in release:
            barrier.set()
        await asyncio.gather(*removals, return_exceptions=True)
        live_turn.set_result(None)


@pytest.mark.parametrize("cancellations", [1, 2])
async def test_cancelling_failed_removal_waits_for_rollback_before_next_removal(
    runtime, tmp_path, monkeypatch, cancellations,
):
    from local_runtime.manager import archives

    workspace, _chat = await worker(runtime, tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    original_revert = archives._revert_state
    calls = 0

    async def paused_revert(*args):
        nonlocal calls
        calls += 1
        if calls == 1:
            entered.set()
            await release.wait()
        await original_revert(*args)

    async def fail_to_stop(*_args, **_kwargs):
        raise TimeoutError("Worker did not stop")

    monkeypatch.setattr(archives, "_revert_state", paused_revert)
    monkeypatch.setattr(runtime, "quiesce_workspace", fail_to_stop)
    first = asyncio.create_task(retire_workspace(runtime.manager_thread, "test-user", workspace.id, force=True))
    second = None
    try:
        await asyncio.wait_for(entered.wait(), 2)
        for _ in range(cancellations):
            first.cancel()
            # Give cancellation its normal opportunity to interrupt the shielded
            # wait; the rollback must still own this actor's retirement lock.
            await asyncio.sleep(0)
            assert not first.done()
        second = asyncio.create_task(retire_workspace(runtime.manager_thread, "test-user", workspace.id, force=True))
        release.set()
        await asyncio.gather(first, second, return_exceptions=True)
        assert not await workspace_archived(runtime, "test-user", workspace.id)
        assert not runtime.workspace_retirement_in_progress("test-user", workspace.id)
    finally:
        release.set()
        await asyncio.gather(first, *([second] if second else []), return_exceptions=True)
