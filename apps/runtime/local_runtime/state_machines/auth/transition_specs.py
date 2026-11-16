"""Declarative Auth transition table (single source of truth)."""

from __future__ import annotations

from local_runtime.state_machines.auth.events import AuthEvent
from local_runtime.state_machines.auth.states import AuthState
from local_runtime.state_machines.core.spec import TransitionSpec, edge

Event = AuthEvent
State = AuthState
AuthTransitionSpec = TransitionSpec[AuthState, AuthEvent]

TRANSITIONS: tuple[AuthTransitionSpec, ...] = (
    edge(
        Event.AUTHENTICATED,
        sources=(State.UNAUTHENTICATED, State.EXPIRED),
        target=State.AUTHENTICATED,
        description="A valid session was established.",
    ),
    edge(
        Event.SESSION_EXPIRED,
        sources=(State.AUTHENTICATED,),
        target=State.EXPIRED,
        description="The active session expired.",
    ),
    edge(
        Event.REFRESH_STARTED,
        sources=(State.AUTHENTICATED, State.EXPIRED),
        target=State.REFRESHING,
        description="A token refresh started.",
    ),
    edge(
        Event.REFRESH_SUCCEEDED,
        sources=(State.REFRESHING,),
        target=State.AUTHENTICATED,
        description="Refresh succeeded; session is valid again.",
    ),
    edge(
        Event.REFRESH_FAILED,
        sources=(State.REFRESHING,),
        target=State.EXPIRED,
        description="Refresh failed; session remains expired.",
    ),
    edge(
        Event.LOGGED_OUT,
        sources=(State.AUTHENTICATED, State.EXPIRED, State.REFRESHING),
        target=State.UNAUTHENTICATED,
        description="The user logged out / session was cleared.",
    ),
)


def all_transition_specs() -> tuple[AuthTransitionSpec, ...]:
    return TRANSITIONS
