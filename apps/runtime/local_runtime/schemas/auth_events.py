"""Auth-domain event facts (global scope)."""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.events import RuntimeEvent
from local_runtime.state_machines.auth.states import AuthState

AUTH_DOMAIN = "auth"
AUTH_SCOPE = "global"


class AuthTransitioned(RuntimeEvent):
    type: Literal["auth.transitioned"] = "auth.transitioned"
    domain: Literal["auth"] = AUTH_DOMAIN
    from_state: AuthState
    to_state: AuthState
