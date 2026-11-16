"""Shared SessionManager pause/hold surface (used by Network & Auth sagas)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

import pytest
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError, SessionManager
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.settings import RuntimeSettings


@pytest.fixture(autouse=True)
def isolated_runtime_data(tmp_path, monkeypatch):
    monkeypatch.setenv("ZOD_DATA_DIR", str(tmp_path / "data"))


def _manager(tmp_path) -> SessionManager:
    settings = RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "t.db")
    # SessionManager.__init__ builds stores from settings + db; pass mocks for
    # the db/session_factory so no real I/O happens.
    return SessionManager(settings, MagicMock(), session_factory=MagicMock())


def test_hold_and_release_toggle_state(tmp_path) -> None:
    mgr = _manager(tmp_path)
    assert mgr.holding_new_turns is False
    mgr.hold_new_turns()
    assert mgr.holding_new_turns is True
    mgr.release_new_turns()
    assert mgr.holding_new_turns is False


@pytest.mark.asyncio
async def test_archived_chat_cannot_recover_even_before_history_cleanup(tmp_path, tmp_db, tmp_session_factory, runtime_settings) -> None:
    from local_runtime.persistence.chat.request_recovery import (
        RecoveryCheckpoint,
        conversation_revision,
    )

    mgr = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    workspace = await mgr.workspace_store.upsert(str(tmp_path))
    await mgr.store.create_chat(user_id="test-user", chat_id="chat", workspace_id=workspace.id)
    await mgr.message_store.init_chat(workspace_id=workspace.id, chat_id="chat")
    record = RecoveryCheckpoint(
        request_id="request", chat_id="chat", workspace_id=workspace.id,
        user_message_id="user", llm_id="model",
        history_revision=await conversation_revision(mgr.message_store, workspace.id, "chat"),
        payload={"messages": [], "gateway_backed": True, "user_id": "test-user"},
    )
    record.payload.pop("gateway_backed")
    assert not await mgr.validate_model_recovery(record)
    record.payload["gateway_backed"] = False
    assert not await mgr.validate_model_recovery(record)
    record.payload["custom_recovery_fingerprint"] = "original"
    mgr.llm_registry.custom_recovery_fingerprint = AsyncMock(return_value="original")
    assert await mgr.validate_model_recovery(record)
    mgr.llm_registry.custom_recovery_fingerprint.return_value = "changed"
    assert not await mgr.validate_model_recovery(record)
    mgr.llm_registry.custom_recovery_fingerprint.return_value = None
    assert not await mgr.validate_model_recovery(record)
    record.payload.pop("custom_recovery_fingerprint")
    record.payload["gateway_backed"] = True
    assert await mgr.validate_model_recovery(record)
    # Archive commits before deleting history; a failed cleanup must not revive it.
    await mgr.store.update_chat("chat", "test-user", status="archived")
    assert not await mgr.validate_model_recovery(record)
    await mgr.close_all()


@pytest.mark.asyncio
async def test_runtime_activity_counts_turns_and_background_tasks(tmp_path) -> None:
    mgr = _manager(tmp_path)
    streaming = SimpleNamespace(
        state=ChatLifecycleState.STREAMING,
        workspace_id="workspace-1",
        running_background_count=MagicMock(return_value=2),
    )
    idle = SimpleNamespace(
        state=ChatLifecycleState.IDLE,
        workspace_id="workspace-1",
        running_background_count=MagicMock(return_value=1),
    )
    waiting = SimpleNamespace(
        state=ChatLifecycleState.WAITING_FOR_APPROVAL,
        workspace_id="workspace-2",
        running_background_count=MagicMock(return_value=0),
    )
    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(
        return_value=["streaming", "idle", "waiting"]
    )
    mgr.chat_agents.get = MagicMock(
        side_effect=lambda cid: {
            "streaming": streaming,
            "idle": idle,
            "waiting": waiting,
        }[cid]
    )

    assert mgr.active_turn_count() == 1
    assert mgr.running_background_task_count() == 3
    assert mgr.waiting_for_input_count() == 1
    assert mgr.has_streaming_agents() is True
    mgr.store.get_chat_by_id = AsyncMock(
        side_effect=lambda chat_id: SimpleNamespace(title=f"Title {chat_id}")
    )
    running, waiting_items = await mgr.activity_chat_items()
    assert [item["chat_id"] for item in running] == ["streaming", "idle"]
    assert waiting_items == [{
        "chat_id": "waiting",
        "workspace_id": "workspace-2",
        "title": "Title waiting",
    }]


@pytest.mark.asyncio
async def test_resume_lifts_hold(tmp_path) -> None:
    mgr = _manager(tmp_path)
    mgr.hold_new_turns()
    await mgr.resume()
    assert mgr.holding_new_turns is False


@pytest.mark.parametrize("auth_first", [False, True])
@pytest.mark.parametrize("recover_auth_first", [False, True])
async def test_network_facts_never_release_auth_hold_or_create_a_network_hold(
    tmp_path, auth_first, recover_auth_first,
) -> None:
    from local_runtime.auth.events_router import on_auth_transitioned
    from local_runtime.event_bus.dedup import SagaDedup
    from local_runtime.network.events_router import on_network_transitioned
    from local_runtime.network.states import NetworkState
    from local_runtime.state_machines.auth.states import AuthState

    mgr = _manager(tmp_path)
    dedup = SagaDedup()

    async def auth(sequence, state):
        await on_auth_transitioned(SimpleNamespace(sequence=sequence, to_state=state), mgr, dedup)

    async def network(sequence, state):
        await on_network_transitioned(SimpleNamespace(sequence=sequence, to_state=state), mgr, dedup)

    down = [(auth, AuthState.EXPIRED), (network, NetworkState.OFFLINE)]
    if not auth_first:
        down.reverse()
    for handler, state in down:
        await handler(1, state)

    recovered = [(auth, AuthState.AUTHENTICATED), (network, NetworkState.ONLINE)]
    if not recover_auth_first:
        recovered.reverse()
    first, second = recovered
    await first[0](2, first[1])
    assert mgr.holding_new_turns is (not recover_auth_first)
    if not recover_auth_first:
        with pytest.raises(RuntimeError, match="held|hold|offline|session|auth"):
            async for _ in mgr.run_prompt("chat", prompt="must remain blocked"):
                pass
    await second[0](2, second[1])
    assert mgr.holding_new_turns is False


async def test_recovery_during_shutdown_cannot_reopen_prompt_admission(tmp_path) -> None:
    from local_runtime.auth.events_router import on_auth_transitioned
    from local_runtime.event_bus.dedup import SagaDedup
    from local_runtime.network.events_router import on_network_transitioned
    from local_runtime.network.states import NetworkState
    from local_runtime.state_machines.auth.states import AuthState

    mgr = _manager(tmp_path)
    await mgr.drain_active_turns()
    dedup = SagaDedup()
    await on_network_transitioned(
        SimpleNamespace(sequence=1, to_state=NetworkState.ONLINE), mgr, dedup,
    )
    await on_auth_transitioned(
        SimpleNamespace(sequence=1, to_state=AuthState.AUTHENTICATED), mgr, dedup,
    )
    assert mgr.holding_new_turns is True


@pytest.mark.asyncio
async def test_pause_active_turns_stops_each_running_agent(tmp_path) -> None:
    mgr = _manager(tmp_path)
    running = SimpleNamespace(
        state=ChatLifecycleState.STREAMING,
        request_stop=AsyncMock(return_value=True),
    )
    idle = SimpleNamespace(
        state=ChatLifecycleState.IDLE,
        request_stop=AsyncMock(return_value=False),
    )
    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(return_value=["c1", "c2"])
    mgr.chat_agents.get = MagicMock(side_effect=lambda cid: {"c1": running, "c2": idle}[cid])

    count = await mgr.pause_active_turns()
    assert count == 1  # only the running agent was signalled
    # The app stopped it, not the user: it is saved as interrupted.
    running.request_stop.assert_awaited_once_with(by_user=False)


@pytest.mark.asyncio
async def test_pause_active_turns_leaves_parked_approvals_waiting(tmp_path) -> None:
    """A transient offline/auth blip must not cancel a turn parked at
    WAITING_FOR_APPROVAL — nothing is in flight while parked, and stopping it
    would silently discard the user's pending decision."""
    mgr = _manager(tmp_path)
    parked = SimpleNamespace(
        state=ChatLifecycleState.WAITING_FOR_APPROVAL,
        request_stop=AsyncMock(return_value=True),
    )
    streaming = SimpleNamespace(
        state=ChatLifecycleState.STREAMING,
        request_stop=AsyncMock(return_value=True),
    )
    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(return_value=["parked", "live"])
    mgr.chat_agents.get = MagicMock(
        side_effect=lambda cid: {"parked": parked, "live": streaming}[cid]
    )

    count = await mgr.pause_active_turns()

    assert count == 1
    parked.request_stop.assert_not_awaited()
    streaming.request_stop.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_prompt_rejects_new_turns_while_held(tmp_path) -> None:
    mgr = _manager(tmp_path)
    mgr.hold_new_turns()

    async def _unexpected_build(_chat_id: str):
        raise AssertionError("held prompt should not build an agent")

    mgr._get_or_build_agent = _unexpected_build

    with pytest.raises(RuntimeError, match="held|hold|offline|session|auth"):
        async for _ in mgr.run_prompt("chat1", prompt="hi"):
            pass


@pytest.mark.asyncio
async def test_quiesce_workspace_closes_matching_agents_before_workspace_resources(
    tmp_path,
) -> None:
    mgr = _manager(tmp_path)
    events: list[str] = []
    agents = {
        "target-a": SimpleNamespace(
            chat_id="target-a",
            workspace_id="ws_target",
            current_turn_task=None,
            request_stop=AsyncMock(),
        ),
        "other": SimpleNamespace(
            chat_id="other",
            workspace_id="ws_other",
            current_turn_task=None,
            request_stop=AsyncMock(),
        ),
        "target-b": SimpleNamespace(
            chat_id="target-b",
            workspace_id="ws_target",
            current_turn_task=None,
            request_stop=AsyncMock(),
        ),
    }

    async def _close(chat_id: str) -> None:
        events.append(f"close:{chat_id}")

    async def _dispose(workspace_id: str) -> bool:
        events.append(f"dispose:{workspace_id}")
        return True

    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(return_value=list(agents))
    mgr.chat_agents.get = MagicMock(side_effect=agents.get)
    mgr.chat_agents.close = AsyncMock(side_effect=_close)
    mgr.workspace_registry = MagicMock()
    mgr.workspace_registry.dispose = AsyncMock(side_effect=_dispose)

    closed = await mgr.quiesce_workspace("ws_target")

    assert closed == 2
    assert events == [
        "close:target-a",
        "close:target-b",
        "dispose:ws_target",
    ]
    mgr.chat_agents.close.assert_has_awaits([call("target-a"), call("target-b")])


@pytest.mark.asyncio
async def test_quiesce_workspace_requires_confirmation_before_stopping_active_turn(
    tmp_path,
) -> None:
    mgr = _manager(tmp_path)
    never_finishes = asyncio.Event()
    turn_task = asyncio.create_task(never_finishes.wait())
    agent = SimpleNamespace(
        chat_id="target",
        workspace_id="ws_target",
        current_turn_task=turn_task,
        request_stop=AsyncMock(return_value=True),
    )
    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(return_value=["target"])
    mgr.chat_agents.get = MagicMock(return_value=agent)
    mgr.chat_agents.close = AsyncMock()
    mgr.workspace_registry = MagicMock()
    mgr.workspace_registry.dispose = AsyncMock(return_value=True)

    try:
        with pytest.raises(ActiveWorkspaceAgentsError) as exc_info:
            await mgr.quiesce_workspace("ws_target", timeout=0.01)

        assert exc_info.value.active_agent_count == 1
        agent.request_stop.assert_not_awaited()
        mgr.chat_agents.close.assert_not_awaited()
        mgr.workspace_registry.dispose.assert_not_awaited()
    finally:
        turn_task.cancel()
        await asyncio.gather(turn_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_forced_quiesce_refuses_disposal_when_a_turn_does_not_drain(
    tmp_path,
) -> None:
    mgr = _manager(tmp_path)
    never_finishes = asyncio.Event()
    turn_task = asyncio.create_task(never_finishes.wait())
    agent = SimpleNamespace(
        chat_id="target",
        workspace_id="ws_target",
        current_turn_task=turn_task,
        request_stop=AsyncMock(return_value=True),
    )
    mgr.chat_agents = MagicMock()
    mgr.chat_agents.active_chat_ids = MagicMock(return_value=["target"])
    mgr.chat_agents.get = MagicMock(return_value=agent)
    mgr.chat_agents.close = AsyncMock()
    mgr.workspace_registry = MagicMock()
    mgr.workspace_registry.dispose = AsyncMock(return_value=True)

    try:
        with pytest.raises(TimeoutError, match="active turn"):
            await mgr.quiesce_workspace("ws_target", force=True, timeout=0.01)

        agent.request_stop.assert_awaited_once()
        mgr.chat_agents.close.assert_not_awaited()
        mgr.workspace_registry.dispose.assert_not_awaited()
    finally:
        turn_task.cancel()
        await asyncio.gather(turn_task, return_exceptions=True)
