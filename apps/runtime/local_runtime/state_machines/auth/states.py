"""States for the global Auth/session state machine."""

from __future__ import annotations

from enum import StrEnum


class AuthState(StrEnum):
    UNAUTHENTICATED = "unauthenticated"
    AUTHENTICATED = "authenticated"
    REFRESHING = "refreshing"
    EXPIRED = "expired"


STATE_DESCRIPTIONS: dict[AuthState, str] = {
    AuthState.UNAUTHENTICATED: "No active session.",
    AuthState.AUTHENTICATED: "A valid session is active.",
    AuthState.REFRESHING: "A token refresh is in progress.",
    AuthState.EXPIRED: "The session expired; re-auth or refresh required.",
}


def canonical_state(state: AuthState | str) -> AuthState:
    return AuthState(state)
