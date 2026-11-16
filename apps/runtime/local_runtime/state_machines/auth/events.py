"""Events for the Auth state machine.

Event values must not collide with ``AuthState`` values (the builder uses the
value as the machine's event-trigger attribute name). ``AUTHENTICATED`` is
therefore valued ``"session_authenticated"`` to avoid colliding with
``AuthState.AUTHENTICATED == "authenticated"``.
"""

from __future__ import annotations

from enum import StrEnum


class AuthEvent(StrEnum):
    AUTHENTICATED = "session_authenticated"
    SESSION_EXPIRED = "session_expired"
    REFRESH_STARTED = "refresh_started"
    REFRESH_SUCCEEDED = "refresh_succeeded"
    REFRESH_FAILED = "refresh_failed"
    LOGGED_OUT = "logged_out"
