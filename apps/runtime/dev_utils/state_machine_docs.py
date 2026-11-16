"""Documentation renderers for declarative state machines."""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from enum import Enum

from local_runtime.chatlifecycle.machine import ChatLifecycleMachine
from local_runtime.chatlifecycle.states import (
    STATE_DESCRIPTIONS,
    ChatLifecycleState,
)
from local_runtime.chatlifecycle.transition_specs import (
    all_transition_specs,
)
from local_runtime.state_machines.core.spec import TransitionSpec
from statemachine import StateMachine
from statemachine.contrib.diagram import formatter


def render_chatlifecycle_state_machine_markdown() -> str:
    return render_state_machine_markdown(
        title="ChatLifecycle State Machine",
        states=ChatLifecycleState,
        state_descriptions=STATE_DESCRIPTIONS,
        transition_specs=all_transition_specs(),
        machine_class=ChatLifecycleMachine,
        intro=(
            "This document is generated from the declarative lifecycle "
            "transition specs."
        ),
        diagram_source="chatlifecycle.dot",
    )


def render_chatlifecycle_state_machine_dot() -> str:
    return render_state_machine_dot(
        machine_class=ChatLifecycleMachine,
    )


def render_state_machine_markdown[StateT: Enum, EventT: Enum](
    *,
    title: str,
    states: Iterable[StateT],
    state_descriptions: Mapping[StateT, str],
    transition_specs: Iterable[TransitionSpec[StateT, EventT]],
    machine_class: type[StateMachine],
    intro: str = "This document is generated from declarative transition specs.",
    diagram_source: str = "state-machine.dot",
) -> str:
    state_list = tuple(states)
    spec_list = tuple(transition_specs)
    lines: list[str] = [
        f"# {title}",
        "",
        intro,
        "",
        "## States",
        "",
        "| State | Meaning |",
        "|---|---|",
    ]
    for state in state_list:
        lines.append(f"| `{state.value}` | {state_descriptions[state]} |")

    lines.extend(
        [
            "",
            "## Diagram",
            "",
            f"Canonical diagram source: `{diagram_source}`.",
            "",
            "```dot",
            render_state_machine_dot(
                machine_class=machine_class,
            ).strip(),
            "```",
            "",
            "When Graphviz is available locally, regenerate docs to also emit "
            "an SVG from this DOT source.",
        ]
    )
    lines.extend(
        [
            "",
            "## Transitions",
            "",
            "| Event | From | To | Description |",
            "|---|---|---|---|",
        ]
    )
    for spec in spec_list:
        sources = ", ".join(f"`{source.value}`" for source in spec.sources)
        lines.append(
            f"| `{spec.event.value}` | {sources} | `{spec.target.value}` | "
            f"{spec.description} |"
        )
    lines.append("")
    return "\n".join(lines)


def render_state_machine_dot(
    *,
    machine_class: type[StateMachine],
) -> str:
    return _normalize_dynamic_dot_ids(formatter.render(machine_class, "dot"))


def _normalize_dynamic_dot_ids(dot: str) -> str:
    dot = _normalize_dynamic_dot_prefix(dot, "__initial_")
    return _normalize_dynamic_dot_prefix(dot, "cluster___atomic_")


def _normalize_dynamic_dot_prefix(dot: str, prefix: str) -> str:
    mapping: dict[str, str] = {}
    pattern = re.compile(rf"\b{re.escape(prefix)}\d+")

    def replace(match: re.Match[str]) -> str:
        value = match.group(0)
        if value not in mapping:
            mapping[value] = f"{prefix}{len(mapping) + 1}"
        return mapping[value]

    return pattern.sub(replace, dot)
