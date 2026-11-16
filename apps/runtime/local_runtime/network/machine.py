"""Network machine wrapper — a pure global state machine (no timers/IO)."""

from __future__ import annotations

import asyncio
from typing import Any

from statemachine import StateMachine
from statemachine.exceptions import TransitionNotAllowed

from local_runtime.network.events import NetworkEvent
from local_runtime.network.states import (
    STATE_DESCRIPTIONS,
    NetworkState,
    canonical_state,
)
from local_runtime.network.transition_specs import all_transition_specs
from local_runtime.state_machines.core.machine_builder import build_state_machine_class

NetworkMachine = build_state_machine_class(
    name="NetworkMachine",
    states=NetworkState,
    state_descriptions=STATE_DESCRIPTIONS,
    transition_specs=all_transition_specs(),
    initial_state=NetworkState.ONLINE,
    final_state=None,  # cyclic: offline can recover to online
)


class Network:
    """Async-aware facade around the python-statemachine object."""

    def __init__(self, owner: Any) -> None:
        self._owner = owner
        self._lock = asyncio.Lock()
        self._machine = NetworkMachine(model=owner, state_field="_state")

    @property
    def machine(self) -> StateMachine:
        return self._machine

    @property
    def state(self) -> NetworkState:
        return canonical_state(self._owner._state)

    async def transition(self, event: NetworkEvent) -> None:
        async with self._lock:
            self._transition_event(event)

    async def try_transition(self, event: NetworkEvent) -> bool:
        """Transition if the event is valid from the current state, else no-op.

        Network signals can arrive in any order (e.g. a ``link_up`` while
        already online); a no-op on an invalid edge is the desired behaviour
        rather than an error."""
        async with self._lock:
            try:
                self._machine.send(event.value)
                return True
            except TransitionNotAllowed:
                return False

    def _transition_event(self, event: NetworkEvent) -> None:
        try:
            self._machine.send(event.value)
        except TransitionNotAllowed as exc:
            raise RuntimeError(
                f"Invalid Network event {event.value!r} from {self.state.value!r}"
            ) from exc
