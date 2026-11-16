"""Typed publisher for auth-domain facts (global scope)."""

from __future__ import annotations

from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.schemas.auth_events import AUTH_SCOPE, AuthTransitioned
from local_runtime.state_machines.auth.states import AuthState


class AuthPublisher(DomainPublisher):
    def transitioned(
        self, *, from_state: AuthState, to_state: AuthState
    ) -> AuthTransitioned:
        return self._emit(
            AuthTransitioned(
                scope_key=AUTH_SCOPE,
                from_state=from_state,
                to_state=to_state,
            )
        )
