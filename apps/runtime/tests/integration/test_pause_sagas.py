"""Network facts wake recovery without cancelling work; losing Cairnly Cloud never pauses local turns."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.auth.events_router import auth_events
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.sessions import SessionManager
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.event_bus.router import EventHandlerRegistration, EventRouter
from local_runtime.network.events_router import network_events
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.network.states import NetworkState
from local_runtime.schemas.events import RuntimeEvent
from local_runtime.settings import RuntimeSettings
from local_runtime.state_machines.auth.states import AuthState

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.network


def _manager_mock() -> MagicMock:
    manager = MagicMock()
    manager.hold_new_turns = MagicMock()
    manager.pause_active_turns = AsyncMock()
    manager.resume = AsyncMock()
    return manager


class _ObservedEventApp(RuntimeEventApp):
    """Acknowledge completion of real bus dispatch, including negative effects."""

    def __init__(self) -> None:
        super().__init__()
        self.completed: list[asyncio.Event] = []
        self.errors: list[Exception] = []

    def _make_subscriber(
        self, registration: EventHandlerRegistration
    ) -> Callable[[RuntimeEvent], Awaitable[None]]:
        subscriber = super()._make_subscriber(registration)
        completed = asyncio.Event()
        self.completed.append(completed)

        async def observed(event: RuntimeEvent) -> None:
            try:
                await subscriber(event)
            except Exception as error:
                self.errors.append(error)
                raise
            finally:
                completed.set()

        return observed

    async def dispatch_complete(self) -> None:
        assert self.completed, "the router must register subscribers"
        await asyncio.wait_for(
            asyncio.gather(*(event.wait() for event in self.completed)), 10
        )
        assert not self.errors, self.errors
        for event in self.completed:
            event.clear()


async def _app_with(router: EventRouter, manager: Any) -> _ObservedEventApp:
    app = _ObservedEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(router)
    await app.start()
    return app


async def test_network_offline_does_not_pause_or_hold_turns() -> None:
    manager = _manager_mock()
    app = await _app_with(network_events, manager)

    try:
        NetworkPublisher(app).transitioned(
            from_state=NetworkState.ONLINE, to_state=NetworkState.OFFLINE
        )
        await app.dispatch_complete()

        manager.hold_new_turns.assert_not_called()
        manager.pause_active_turns.assert_not_awaited()
        manager.resume.assert_not_awaited()
    finally:
        await app.close()


async def test_network_back_online_wakes_model_recovery() -> None:
    manager = _manager_mock()
    app = await _app_with(network_events, manager)

    try:
        NetworkPublisher(app).transitioned(
            from_state=NetworkState.OFFLINE, to_state=NetworkState.ONLINE
        )
        await app.dispatch_complete()

        manager.wake_model_recovery.assert_called_once()
        manager.resume.assert_not_awaited()
        manager.hold_new_turns.assert_not_called()
    finally:
        await app.close()


async def test_cairnly_cloud_loss_does_not_pause_or_hold_local_turns() -> None:
    manager = _manager_mock()
    app = await _app_with(auth_events, manager)

    try:
        AuthPublisher(app).transitioned(
            from_state=AuthState.AUTHENTICATED, to_state=AuthState.EXPIRED
        )
        await app.dispatch_complete()

        manager.hold_new_turns.assert_not_called()
        manager.pause_active_turns.assert_not_awaited()
    finally:
        await app.close()


async def test_network_drop_does_not_cancel_live_tool_turn(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """A real local-tool turn continues despite an unrelated offline fact."""
    ws = tmp_path / "wsroot"
    ws.mkdir()

    # A tool runs, then the assistant streams narration and blocks indefinitely
    # — i.e. the turn is genuinely in flight when the network drops.
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "made.txt", "content": "ran before drop"}),
            text_step("narrating the result in detail", chunks=4, block=True),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm)

    settings = RuntimeSettings(
        dev_mode=True, default_cwd=tmp_path, db_path=tmp_path / "t.db"
    )
    manager = SessionManager(settings, MagicMock(), session_factory=MagicMock())

    async def _factory() -> ChatAgent:
        return agent

    # Register the real agent so active_chat_ids()/pause_active_turns can find it.
    await manager.chat_agents.get_or_create(seeded.chat_id, _factory)

    # Wire the REAL network saga to the REAL manager.
    app = await _app_with(network_events, manager)

    # Drive the live turn through the real agent (run_turn sets _current_task, so
    # request_stop can cancel it). Consume in the background until it is streaming.
    events: list[dict] = []
    streaming = asyncio.Event()

    async def _consume() -> None:
        async for ev in agent.run_turn(prompt="make a file and explain"):
            events.append(ev)
            if ev.get("type") == "text_delta":
                streaming.set()

    task = asyncio.create_task(_consume())
    try:
        await asyncio.wait_for(streaming.wait(), 15)
        assert agent.state == ChatAgentState.STREAMING

        # Network facts must not interrupt unrelated model/tool work.
        NetworkPublisher(app).transitioned(
            from_state=NetworkState.ONLINE, to_state=NetworkState.OFFLINE
        )
        await app.dispatch_complete()
        assert not task.done()
        assert not manager.holding_new_turns
        assert (ws / "made.txt").read_text() == "ran before drop"
        assert agent.state == ChatAgentState.STREAMING
        NetworkPublisher(app).transitioned(
            from_state=NetworkState.OFFLINE, to_state=NetworkState.ONLINE
        )
        await app.dispatch_complete()
        assert not manager.holding_new_turns
    finally:
        try:
            await agent.request_stop()
            await asyncio.wait_for(task, timeout=15.0)
        finally:
            await app.close()
