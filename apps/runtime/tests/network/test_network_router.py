"""1B.2 — Network domain router: network state wakes recovery without globally pausing chats."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.network.events_router import network_events
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.network.states import NetworkState


class FakeManager:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def wake_model_recovery(self) -> None:
        self.calls.append("wake")

    def hold_new_turns(self, *, reason: str) -> None:
        assert reason == "network"
        self.calls.append("hold")

    async def pause_active_turns(self) -> int:
        self.calls.append("pause")
        return 0

    async def resume(self, *, reason: str) -> None:
        assert reason == "network"
        self.calls.append("resume")


def _app(manager: FakeManager) -> RuntimeEventApp:
    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(network_events)
    return app


async def _drain_until(predicate, *, ticks: int = 50) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_offline_does_not_pause_or_hold() -> None:
    mgr = FakeManager()
    pub = NetworkPublisher(_app(mgr))
    pub.transitioned(from_state=NetworkState.ONLINE, to_state=NetworkState.OFFLINE)
    await _drain_until(lambda: "pause" in mgr.calls)
    assert mgr.calls == []


@pytest.mark.asyncio
async def test_online_wakes_model_recovery() -> None:
    mgr = FakeManager()
    pub = NetworkPublisher(_app(mgr))
    pub.transitioned(from_state=NetworkState.OFFLINE, to_state=NetworkState.ONLINE)
    await _drain_until(lambda: "wake" in mgr.calls)
    assert mgr.calls == ["wake"]


@pytest.mark.asyncio
async def test_gateway_unreachable_does_not_block_other_providers() -> None:
    mgr = FakeManager()
    pub = NetworkPublisher(_app(mgr))
    pub.transitioned(
        from_state=NetworkState.ONLINE, to_state=NetworkState.GATEWAY_UNREACHABLE
    )
    await _drain_until(lambda: "pause" in mgr.calls)
    assert mgr.calls == []
