"""McpConnection machine wrapper — a pure state machine (no timers/IO).

One instance per ``(workspace_id, alias)``. The owner object holds the
``_state`` field; transitions are validated against the declarative specs.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import Any

from statemachine import StateMachine
from statemachine.exceptions import TransitionNotAllowed

from local_runtime.state_machines.core.machine_builder import build_state_machine_class
from local_runtime.state_machines.mcpconnection.events import McpConnectionEvent
from local_runtime.state_machines.mcpconnection.states import (
    STATE_DESCRIPTIONS,
    McpConnectionState,
    canonical_state,
)
from local_runtime.state_machines.mcpconnection.transition_specs import (
    all_transition_specs,
)

McpConnectionMachine = build_state_machine_class(
    name="McpConnectionMachine",
    states=McpConnectionState,
    state_descriptions=STATE_DESCRIPTIONS,
    transition_specs=all_transition_specs(),
    initial_state=McpConnectionState.DISCONNECTED,
    final_state=None,  # cyclic: disconnected can re-connect
)


class McpConnection:
    """Async-aware facade around the python-statemachine object."""

    def __init__(self, owner: Any) -> None:
        self._owner = owner
        self._lock = asyncio.Lock()
        self._machine = McpConnectionMachine(model=owner, state_field="_state")

    @property
    def machine(self) -> StateMachine:
        return self._machine

    @property
    def state(self) -> McpConnectionState:
        return canonical_state(self._owner._state)

    async def transition(self, event: McpConnectionEvent) -> None:
        async with self._lock:
            self._transition_event(event)

    async def transition_if(
        self,
        event: McpConnectionEvent,
        *,
        allowed_sources: Iterable[McpConnectionState],
    ) -> bool:
        allowed = tuple(allowed_sources)
        async with self._lock:
            if self.state not in allowed:
                return False
            self._transition_event(event)
            return True

    def _transition_event(self, event: McpConnectionEvent) -> None:
        try:
            self._machine.send(event.value)
        except TransitionNotAllowed as exc:
            raise RuntimeError(
                f"Invalid McpConnection event {event.value!r} "
                f"from {self.state.value!r}"
            ) from exc
