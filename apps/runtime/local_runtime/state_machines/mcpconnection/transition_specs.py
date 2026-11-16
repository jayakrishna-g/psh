"""Declarative McpConnection transition table (single source of truth).

The machine is pure — no timers/IO. The *saga/driver* owns the backoff timer
(scheduling ``backoff_elapsed``) and the health ping (scheduling
``ping_timeout``/``ping_ok``); it only commands these events.
"""

from __future__ import annotations

from local_runtime.state_machines.core.spec import TransitionSpec, edge
from local_runtime.state_machines.mcpconnection.events import McpConnectionEvent
from local_runtime.state_machines.mcpconnection.states import McpConnectionState

Event = McpConnectionEvent
State = McpConnectionState
McpConnectionTransitionSpec = TransitionSpec[McpConnectionState, McpConnectionEvent]

TRANSITIONS: tuple[McpConnectionTransitionSpec, ...] = (
    edge(
        Event.CONNECT_REQUESTED,
        sources=(State.DISCONNECTED, State.FAILED),
        target=State.CONNECTING,
        description="A connection attempt has been requested.",
    ),
    edge(
        Event.HANDSHAKE_OK,
        sources=(State.CONNECTING,),
        target=State.CONNECTED,
        description="The MCP handshake succeeded.",
    ),
    edge(
        Event.HANDSHAKE_ERROR,
        sources=(State.CONNECTING,),
        target=State.FAILED,
        description="The MCP handshake failed; await backoff.",
    ),
    edge(
        Event.PING_TIMEOUT,
        sources=(State.CONNECTED,),
        target=State.DEGRADED,
        description="A health ping timed out; connection is degraded.",
    ),
    edge(
        Event.PING_OK,
        sources=(State.DEGRADED,),
        target=State.CONNECTED,
        description="A health ping recovered; connection is healthy again.",
    ),
    edge(
        Event.ERROR_THRESHOLD,
        sources=(State.DEGRADED,),
        target=State.FAILED,
        description="Degraded errors crossed the threshold; mark failed.",
    ),
    edge(
        Event.BACKOFF_ELAPSED,
        sources=(State.FAILED,),
        target=State.CONNECTING,
        description="Backoff elapsed; retry the connection.",
    ),
    edge(
        Event.DISCONNECT_REQUESTED,
        sources=(
            State.CONNECTING,
            State.CONNECTED,
            State.DEGRADED,
            State.FAILED,
        ),
        target=State.DISCONNECTED,
        description="A disconnect was requested.",
    ),
)


def all_transition_specs() -> tuple[McpConnectionTransitionSpec, ...]:
    return TRANSITIONS
