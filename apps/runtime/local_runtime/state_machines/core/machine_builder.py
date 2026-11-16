"""Helpers for constructing python-statemachine classes from specs."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from enum import Enum
from typing import Any

from local_runtime.state_machines.core.spec import TransitionSpec
from statemachine import State, StateMachine


def build_state_machine_class[StateT: Enum, EventT: Enum](
    *,
    name: str,
    states: Iterable[StateT],
    state_descriptions: Mapping[StateT, str],
    transition_specs: Iterable[TransitionSpec[StateT, EventT]],
    initial_state: StateT,
    final_state: StateT | None = None,
) -> type[StateMachine]:
    """Build a ``StateMachine`` subclass from a declarative transition table.

    ``final_state`` is optional: cyclic machines (MCP connection, network, auth)
    have no terminal state, so pass ``None``. python-statemachine forbids
    declaring transitions out of a state marked ``final``.

    Event values are used directly as the machine's event-trigger attribute
    names, so an event value must not collide with a state value (guarded
    below).
    """

    state_attrs: dict[StateT, State] = {}
    attrs: dict[str, Any] = {}
    for state in states:
        state_attr = State(
            state_descriptions[state],
            value=state,
            initial=state is initial_state,
            final=final_state is not None and state is final_state,
        )
        state_attrs[state] = state_attr
        attrs[str(state.value)] = state_attr

    for spec in transition_specs:
        expression = None
        for source in spec.sources:
            edge = state_attrs[source].to(
                state_attrs[spec.target],
                event=str(spec.event.value),
            )
            expression = edge if expression is None else expression | edge
        event_attr = str(spec.event.value)
        if event_attr in attrs:
            raise ValueError(f"State machine attribute {event_attr!r} is duplicated")
        attrs[event_attr] = expression

    return type(name, (StateMachine,), attrs)
