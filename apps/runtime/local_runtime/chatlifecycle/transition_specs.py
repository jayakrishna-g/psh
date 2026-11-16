"""Declarative ChatLifecycle transition table."""

from local_runtime.chatlifecycle.events import (
    ChatLifecycleEvent,
)
from local_runtime.chatlifecycle.states import (
    ChatLifecycleState,
    non_terminal_states,
)
from local_runtime.state_machines.core.spec import TransitionSpec, edge

Event = ChatLifecycleEvent
State = ChatLifecycleState
ChatLifecycleTransitionSpec = TransitionSpec[ChatLifecycleState, ChatLifecycleEvent]

TRANSITIONS: tuple[ChatLifecycleTransitionSpec, ...] = (
    edge(
        Event.PREPARE_REQUESTED,
        sources=(State.UNBUILT, State.IDLE, State.SUSPENDED),
        target=State.PREPARING,
        description="A build or rebuild has been requested.",
    ),
    edge(
        Event.PREPARE_SUCCEEDED,
        sources=(State.PREPARING,),
        target=State.IDLE,
        description="Build completed successfully and the agent is ready.",
    ),
    edge(
        Event.PREPARE_FAILED,
        sources=(State.PREPARING,),
        target=State.UNBUILT,
        description="Build failed; release resources and return to an unbuilt shell.",
    ),
    edge(
        Event.TURN_STARTED,
        sources=(State.IDLE,),
        target=State.STREAMING,
        description="A user turn has started streaming.",
    ),
    edge(
        Event.APPROVAL_REQUESTED,
        sources=(State.STREAMING,),
        target=State.WAITING_FOR_APPROVAL,
        description="Streaming paused while awaiting tool approval.",
    ),
    edge(
        Event.APPROVAL_RESOLVED,
        sources=(State.WAITING_FOR_APPROVAL,),
        target=State.STREAMING,
        description="Tool approval was resolved and streaming can resume.",
    ),
    edge(
        Event.TURN_COMPLETED,
        sources=(State.STREAMING, State.WAITING_FOR_APPROVAL),
        target=State.PERSISTING,
        description="The turn ended normally and is ready to persist.",
    ),
    edge(
        Event.TURN_FAILED,
        sources=(State.STREAMING, State.WAITING_FOR_APPROVAL),
        target=State.PERSISTING,
        description="The turn failed but partial output still needs persistence.",
    ),
    edge(
        Event.STOP_REQUESTED,
        sources=(State.STREAMING, State.WAITING_FOR_APPROVAL),
        target=State.STOPPED,
        description="The user stopped the active stream.",
    ),
    edge(
        Event.STOP_READY_TO_PERSIST,
        sources=(State.STOPPED,),
        target=State.PERSISTING,
        description="Stopped partial output is ready to persist.",
    ),
    edge(
        Event.PERSIST_SUCCEEDED,
        sources=(State.PERSISTING,),
        target=State.IDLE,
        description="Turn persistence completed successfully.",
    ),
    edge(
        Event.PERSIST_FAILED,
        sources=(State.PERSISTING,),
        target=State.ERROR,
        description="Turn persistence failed; the agent is recoverable.",
    ),
    edge(
        Event.ERROR_RECOVERED,
        sources=(State.ERROR,),
        target=State.IDLE,
        description="The recoverable error state was cleared.",
    ),
    edge(
        Event.SUSPEND_REQUESTED,
        sources=(State.IDLE, State.ERROR),
        target=State.SUSPENDED,
        description="Release heavy resources while preserving the shell.",
    ),
    edge(
        Event.STALE_TIMEOUT_ELAPSED,
        sources=(State.SUSPENDED,),
        target=State.STALE,
        description="Suspended agent exceeded the stale TTL and can be evicted.",
    ),
    edge(
        Event.CLOSE_REQUESTED,
        sources=non_terminal_states(),
        target=State.CLOSED,
        description="Archive or shutdown closes the agent lifecycle terminally.",
    ),
)


def all_transition_specs() -> tuple[ChatLifecycleTransitionSpec, ...]:
    return TRANSITIONS
