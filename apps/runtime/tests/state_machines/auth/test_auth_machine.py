"""1B.3 — Auth state machine: pure edges, deterministic refresh fork."""

from __future__ import annotations

import pytest
from local_runtime.state_machines.auth.events import AuthEvent
from local_runtime.state_machines.auth.machine import Auth
from local_runtime.state_machines.auth.states import AuthState
from local_runtime.state_machines.auth.transition_specs import all_transition_specs


def _owner(state: AuthState):
    owner = type("Owner", (), {})()
    owner._state = state
    return owner


@pytest.mark.asyncio
async def test_all_declared_edges_are_valid() -> None:
    for spec in all_transition_specs():
        for source in spec.sources:
            owner = _owner(source)
            await Auth(owner).transition(spec.event)
            assert owner._state == spec.target


@pytest.mark.asyncio
async def test_refresh_fork_resolves_deterministically() -> None:
    ok = _owner(AuthState.REFRESHING)
    await Auth(ok).transition(AuthEvent.REFRESH_SUCCEEDED)
    assert ok._state == AuthState.AUTHENTICATED

    bad = _owner(AuthState.REFRESHING)
    await Auth(bad).transition(AuthEvent.REFRESH_FAILED)
    assert bad._state == AuthState.EXPIRED


@pytest.mark.asyncio
async def test_logout_from_any_session_state() -> None:
    for state in (AuthState.AUTHENTICATED, AuthState.EXPIRED, AuthState.REFRESHING):
        owner = _owner(state)
        await Auth(owner).transition(AuthEvent.LOGGED_OUT)
        assert owner._state == AuthState.UNAUTHENTICATED


@pytest.mark.asyncio
async def test_authenticated_required_before_expire() -> None:
    owner = _owner(AuthState.UNAUTHENTICATED)
    with pytest.raises(RuntimeError, match="Invalid Auth event"):
        await Auth(owner).transition(AuthEvent.SESSION_EXPIRED)


@pytest.mark.asyncio
async def test_expired_can_reauthenticate() -> None:
    owner = _owner(AuthState.EXPIRED)
    await Auth(owner).transition(AuthEvent.AUTHENTICATED)
    assert owner._state == AuthState.AUTHENTICATED
