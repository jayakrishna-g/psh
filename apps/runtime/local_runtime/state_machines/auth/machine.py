"""Auth machine wrapper — a pure global state machine (no timers/IO)."""

from __future__ import annotations

import asyncio
from typing import Any

from statemachine import StateMachine
from statemachine.exceptions import TransitionNotAllowed

from local_runtime.state_machines.auth.events import AuthEvent
from local_runtime.state_machines.auth.states import (
    STATE_DESCRIPTIONS,
    AuthState,
    canonical_state,
)
from local_runtime.state_machines.auth.transition_specs import all_transition_specs
from local_runtime.state_machines.core.machine_builder import build_state_machine_class

AuthMachine = build_state_machine_class(
    name="AuthMachine",
    states=AuthState,
    state_descriptions=STATE_DESCRIPTIONS,
    transition_specs=all_transition_specs(),
    initial_state=AuthState.UNAUTHENTICATED,
    final_state=None,  # cyclic: unauthenticated can authenticate
)


class Auth:
    """Async-aware facade around the python-statemachine object."""

    def __init__(self, owner: Any) -> None:
        self._owner = owner
        self._lock = asyncio.Lock()
        self._machine = AuthMachine(model=owner, state_field="_state")

    @property
    def machine(self) -> StateMachine:
        return self._machine

    @property
    def state(self) -> AuthState:
        return canonical_state(self._owner._state)

    async def transition(self, event: AuthEvent) -> None:
        async with self._lock:
            self._transition_event(event)

    async def try_transition(self, event: AuthEvent) -> bool:
        async with self._lock:
            try:
                self._machine.send(event.value)
                return True
            except TransitionNotAllowed:
                return False

    def _transition_event(self, event: AuthEvent) -> None:
        try:
            self._machine.send(event.value)
        except TransitionNotAllowed as exc:
            raise RuntimeError(
                f"Invalid Auth event {event.value!r} from {self.state.value!r}"
            ) from exc
