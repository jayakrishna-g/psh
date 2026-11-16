"""1B.3 driver — AuthTracker maps facade signals to Auth machine + facts."""

from __future__ import annotations

import pytest
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.auth.tracker import AuthTracker
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.schemas.auth_events import AuthTransitioned
from local_runtime.state_machines.auth.states import AuthState


def _tracker(app: RuntimeEventApp, **kw) -> AuthTracker:
    return AuthTracker(publisher=AuthPublisher(app), **kw)


def _collect(app: RuntimeEventApp) -> list[AuthTransitioned]:
    seen: list[AuthTransitioned] = []
    app.bus.subscribe_sync(seen.append, domain="auth")
    return seen


@pytest.mark.asyncio
async def test_authenticated_signal_transitions_and_publishes() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("authenticated")
    assert tracker.state is AuthState.AUTHENTICATED
    assert len(seen) == 1
    assert seen[0].to_state is AuthState.AUTHENTICATED


@pytest.mark.asyncio
async def test_logout_from_authenticated_publishes_unauthenticated() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app, initial_state=AuthState.AUTHENTICATED)
    seen = _collect(app)
    await tracker.on_signal("logged_out")
    assert tracker.state is AuthState.UNAUTHENTICATED
    assert seen[-1].to_state is AuthState.UNAUTHENTICATED


@pytest.mark.asyncio
async def test_session_expired_from_authenticated_publishes_expired() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app, initial_state=AuthState.AUTHENTICATED)
    seen = _collect(app)
    await tracker.on_signal("session_expired")
    assert tracker.state is AuthState.EXPIRED
    assert seen[-1].to_state is AuthState.EXPIRED


@pytest.mark.asyncio
async def test_redundant_signal_is_noop_no_publish() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app, initial_state=AuthState.AUTHENTICATED)
    seen = _collect(app)
    # "authenticated" is invalid from AUTHENTICATED -> try_transition no-ops.
    await tracker.on_signal("authenticated")
    assert tracker.state is AuthState.AUTHENTICATED
    assert seen == []


@pytest.mark.asyncio
async def test_refresh_flow_started_then_failed() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app, initial_state=AuthState.AUTHENTICATED)
    seen = _collect(app)
    await tracker.on_signal("refresh_started")
    assert tracker.state is AuthState.REFRESHING
    await tracker.on_signal("refresh_failed")
    assert tracker.state is AuthState.EXPIRED
    assert [e.to_state for e in seen] == [AuthState.REFRESHING, AuthState.EXPIRED]


@pytest.mark.asyncio
async def test_unknown_signal_ignored() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app)
    seen = _collect(app)
    await tracker.on_signal("bogus")
    assert tracker.state is AuthState.UNAUTHENTICATED
    assert seen == []
