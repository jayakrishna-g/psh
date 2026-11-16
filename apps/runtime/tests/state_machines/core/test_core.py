from __future__ import annotations

from enum import Enum

import pytest
from local_runtime.state_machines.core.listeners import TransitionPublisherListener
from local_runtime.state_machines.core.machine_builder import build_state_machine_class
from local_runtime.state_machines.core.spec import edge
from statemachine.exceptions import TransitionNotAllowed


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


def test_build_state_machine_class_from_declarative_specs() -> None:
    machine_cls = build_state_machine_class(
        name="ExampleMachine",
        states=State,
        state_descriptions=DESCRIPTIONS,
        transition_specs=SPECS,
        initial_state=State.NEW,
        final_state=State.DONE,
    )
    owner = type("Owner", (), {"state": State.NEW})()
    machine = machine_cls(model=owner, state_field="state")

    machine.send("start")
    assert owner.state == State.RUNNING

    machine.send("finish")
    assert owner.state == State.DONE

    with pytest.raises(TransitionNotAllowed):
        machine.send("start")


def test_transition_publisher_listener_builds_event_from_python_statemachine_args() -> None:
    published: list[dict[str, str]] = []
    listener = TransitionPublisherListener(
        event_factory=lambda **kwargs: kwargs,
        publish=published.append,
    )
    event = type("EventObj", (), {"id": "start"})()
    source = type("SourceObj", (), {"value": "new"})()
    target = type("TargetObj", (), {"value": "running"})()

    listener.after_transition(event=event, source=source, target=target)

    assert published == [
        {
            "event_id": "start",
            "source_value": "new",
            "target_value": "running",
        }
    ]
