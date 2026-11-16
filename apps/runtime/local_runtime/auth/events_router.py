"""Auth domain event router (saga).

On ``auth.transitioned`` to EXPIRED/UNAUTHENTICATED, cancel in-flight turns and
hold new ones (the user must re-auth); on return to AUTHENTICATED, release.
Idempotent per sequence; commands the manager directly (no-cycle).
"""

from __future__ import annotations

from typing import Annotated, Any

from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.auth_events import (
    AUTH_DOMAIN,
    AUTH_SCOPE,
    AuthTransitioned,
)
from local_runtime.state_machines.auth.states import AuthState

auth_events = EventRouter(domain=AUTH_DOMAIN)

_LOST = (AuthState.EXPIRED, AuthState.UNAUTHENTICATED)


@auth_events.on(AuthTransitioned)
async def on_auth_transitioned(
    event: AuthTransitioned,
    manager: Annotated[Any, Depends(get_session_manager)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    if not dedup.first_time(AUTH_DOMAIN, AUTH_SCOPE, event.sequence):
        return
    manager.llm_registry.clear_user_state()
    if event.to_state in _LOST:
        manager.hold_new_turns(reason="auth")
        await manager.pause_active_turns()
    elif event.to_state is AuthState.AUTHENTICATED:
        await manager.resume(reason="auth")
