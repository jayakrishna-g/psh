"""States for the ChatLifecycle state machine."""

from __future__ import annotations

from enum import StrEnum


class ChatLifecycleState(StrEnum):
    """Lifecycle state of a chat-bound agent."""

    UNBUILT = "unbuilt"
    PREPARING = "preparing"
    IDLE = "idle"
    STREAMING = "streaming"
    WAITING_FOR_APPROVAL = "waiting_for_approval"
    STOPPED = "stopped"
    PERSISTING = "persisting"
    ERROR = "error"
    SUSPENDED = "suspended"
    STALE = "stale"
    CLOSED = "closed"

    # Compatibility aliases for the pre-lifecycle ChatAgentState names.
    INITIALIZED = "unbuilt"
    BUILDING = "preparing"
    READY = "idle"
    RUNNING = "streaming"
    AWAITING_APPROVAL = "waiting_for_approval"


STATE_DESCRIPTIONS: dict[ChatLifecycleState, str] = {
    ChatLifecycleState.UNBUILT: "Agent shell exists; heavy resources are absent.",
    ChatLifecycleState.PREPARING: "Build or rebuild is running.",
    ChatLifecycleState.IDLE: "Built and ready for a turn.",
    ChatLifecycleState.STREAMING: "A turn is actively producing assistant events.",
    ChatLifecycleState.WAITING_FOR_APPROVAL: "The turn is paused for approval.",
    ChatLifecycleState.STOPPED: "User stop is acknowledged; partial output still needs commit.",
    ChatLifecycleState.PERSISTING: "Turn output and metadata are being committed.",
    ChatLifecycleState.ERROR: "Recoverable failed lifecycle state.",
    ChatLifecycleState.SUSPENDED: "Heavy resources have been released.",
    ChatLifecycleState.STALE: "Suspended agent is eligible for eviction.",
    ChatLifecycleState.CLOSED: "Terminal lifecycle state.",
}


def canonical_state(state: ChatLifecycleState | str) -> ChatLifecycleState:
    return ChatLifecycleState(state)


def non_terminal_states() -> tuple[ChatLifecycleState, ...]:
    return tuple(
        state
        for state in ChatLifecycleState
        if state is not ChatLifecycleState.CLOSED
    )
