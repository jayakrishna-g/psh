"""AuthTracker — drives the (pure) Auth state machine from facade signals.

The ``AuthFacade`` emits bare signal-name strings (including "authenticated",
"logged_out", and "session_expired") with no knowledge of the bus or the state
machine. This tracker maps those signals to ``AuthEvent``
transitions on the pure Auth machine and publishes ``auth.transitioned`` facts
on state change; the auth saga reacts (cancel/hold turns, resume).

Signals arrive unordered (e.g. a redundant "authenticated"), so each is applied
via the machine's ``try_transition`` (a no-op on an invalid edge).
"""

from __future__ import annotations

import structlog

from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.state_machines.auth.events import AuthEvent
from local_runtime.state_machines.auth.machine import Auth
from local_runtime.state_machines.auth.states import AuthState

logger = structlog.get_logger(__name__)

_SIGNAL_TO_EVENT: dict[str, AuthEvent] = {
    "authenticated": AuthEvent.AUTHENTICATED,
    "logged_out": AuthEvent.LOGGED_OUT,
    "session_expired": AuthEvent.SESSION_EXPIRED,
    "refresh_started": AuthEvent.REFRESH_STARTED,
    "refresh_succeeded": AuthEvent.REFRESH_SUCCEEDED,
    "refresh_failed": AuthEvent.REFRESH_FAILED,
}


class _Owner:
    def __init__(self, state: AuthState) -> None:
        self._state = state


class AuthTracker:
    """Maps facade auth signals → Auth machine transitions → published facts."""

    def __init__(
        self,
        *,
        publisher: AuthPublisher,
        initial_state: AuthState = AuthState.UNAUTHENTICATED,
    ) -> None:
        self._publisher = publisher
        self._owner = _Owner(initial_state)
        self._machine = Auth(self._owner)

    @property
    def state(self) -> AuthState:
        return self._machine.state

    async def on_signal(self, signal: str) -> None:
        """Apply one facade signal to the machine; publish on a real change."""
        event = _SIGNAL_TO_EVENT.get(signal)
        if event is None:
            logger.debug("Unknown auth signal ignored", signal=signal)
            return
        before = self._machine.state
        await self._machine.try_transition(event)
        after = self._machine.state
        if after != before:
            self._publisher.transitioned(from_state=before, to_state=after)
