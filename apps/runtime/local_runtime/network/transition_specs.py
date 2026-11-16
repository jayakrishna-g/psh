"""Declarative Network transition table (single source of truth).

The machine is pure. The ``NetworkProbe`` (saga layer) owns the probe loop and
the ``HysteresisCounter``; it commands debounced soft events. Hard link events
fire immediately (no debounce).
"""

from __future__ import annotations

from local_runtime.network.events import NetworkEvent
from local_runtime.network.states import NetworkState
from local_runtime.state_machines.core.spec import TransitionSpec, edge

Event = NetworkEvent
State = NetworkState
NetworkTransitionSpec = TransitionSpec[NetworkState, NetworkEvent]

TRANSITIONS: tuple[NetworkTransitionSpec, ...] = (
    edge(
        Event.PROBE_SLOW,
        sources=(State.ONLINE,),
        target=State.DEGRADED,
        description="Sustained slow probes; network degraded.",
    ),
    edge(
        Event.PROBE_OK,
        sources=(State.DEGRADED,),
        target=State.ONLINE,
        description="Probes recovered; network healthy.",
    ),
    edge(
        Event.GATEWAY_FAIL,
        sources=(State.ONLINE, State.DEGRADED),
        target=State.GATEWAY_UNREACHABLE,
        description="Gateway sustained failures; unreachable.",
    ),
    edge(
        Event.GATEWAY_OK,
        sources=(State.GATEWAY_UNREACHABLE,),
        target=State.ONLINE,
        description="Gateway recovered.",
    ),
    edge(
        Event.LINK_DOWN,
        sources=(State.ONLINE, State.DEGRADED, State.GATEWAY_UNREACHABLE),
        target=State.OFFLINE,
        description="Hard link loss; offline immediately.",
    ),
    edge(
        Event.LINK_UP,
        sources=(State.OFFLINE,),
        target=State.ONLINE,
        description="Link restored.",
    ),
)


def all_transition_specs() -> tuple[NetworkTransitionSpec, ...]:
    return TRANSITIONS
