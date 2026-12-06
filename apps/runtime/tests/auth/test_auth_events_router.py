"""Auth domain router: losing Cairnly Cloud never pauses local work; re-auth resumes."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.auth.events_router import auth_events
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.state_machines.auth.states import AuthState


class FakeManager:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.llm_registry = self

    def clear_user_state(self) -> None:
        self.calls.append("clear_credentials")

    def hold_new_turns(self, *, reason: str) -> None:
        assert reason == "auth"
        self.calls.append("hold")

    async def pause_active_turns(self) -> int:
        self.calls.append("pause")
        return 0

    async def resume(self, *, reason: str) -> None:
        assert reason == "auth"
        self.calls.append("resume")


def _app(manager: FakeManager) -> RuntimeEventApp:
    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(auth_events)
    return app


async def _drain_until(predicate, *, ticks: int = 50) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


@pytest.mark.asyncio
@pytest.mark.parametrize("lost", [AuthState.EXPIRED, AuthState.UNAUTHENTICATED])
async def test_losing_cairnly_cloud_neither_pauses_nor_holds_turns(lost: AuthState) -> None:
    mgr = FakeManager()
    pub = AuthPublisher(_app(mgr))
    pub.transitioned(from_state=AuthState.AUTHENTICATED, to_state=lost)
    await _drain_until(lambda: "clear_credentials" in mgr.calls)
    await _drain_until(lambda: False, ticks=20)
    assert mgr.calls == ["clear_credentials"]


@pytest.mark.asyncio
async def test_reauth_resumes() -> None:
    mgr = FakeManager()
    pub = AuthPublisher(_app(mgr))
    pub.transitioned(
        from_state=AuthState.EXPIRED, to_state=AuthState.AUTHENTICATED
    )
    await _drain_until(lambda: "resume" in mgr.calls)
    assert mgr.calls == ["clear_credentials", "resume"]
