from __future__ import annotations

from enum import Enum

from dev_utils.state_machine_docs import render_state_machine_markdown
from local_runtime.state_machines.core.machine_builder import build_state_machine_class
from local_runtime.state_machines.core.spec import edge


class State(Enum):
    NEW = "new"
    RUNNING = "running"
    DONE = "done"


class Event(Enum):
    START = "start"
    FINISH = "finish"


DESCRIPTIONS = {
    State.NEW: "Not started.",
    State.RUNNING: "Work is in progress.",
    State.DONE: "Terminal state.",
}


SPECS = (
    edge(
        Event.START,
        sources=(State.NEW,),
        target=State.RUNNING,
        description="Begin work.",
    ),
    edge(
        Event.FINISH,
        sources=(State.RUNNING,),
        target=State.DONE,
        description="Finish work.",
    ),
)

ExampleMachine = build_state_machine_class(
    name="ExampleMachine",
    states=State,
    state_descriptions=DESCRIPTIONS,
    transition_specs=SPECS,
    initial_state=State.NEW,
    final_state=State.DONE,
)


def test_render_state_machine_markdown_contains_states_dot_and_table() -> None:
    markdown = render_state_machine_markdown(
        title="Example State Machine",
        states=State,
        state_descriptions=DESCRIPTIONS,
        transition_specs=SPECS,
        machine_class=ExampleMachine,
    )

    assert "# Example State Machine" in markdown
    assert "| `new` | Not started. |" in markdown
    assert "stateDiagram-v2" not in markdown
    assert "```dot" in markdown
    assert "digraph ExampleMachine" in markdown
    assert "Transition numbers show declaration order" not in markdown
    assert "Trigger start" not in markdown
    assert "1. start" not in markdown
    assert "start" in markdown
    assert "| `finish` | `running` | `done` | Finish work. |" in markdown
