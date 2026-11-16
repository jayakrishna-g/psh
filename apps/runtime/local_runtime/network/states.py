"""States for the global Network state machine."""

from __future__ import annotations

from enum import StrEnum


class NetworkState(StrEnum):
    ONLINE = "online"
    DEGRADED = "degraded"
    GATEWAY_UNREACHABLE = "gateway_unreachable"
    OFFLINE = "offline"


STATE_DESCRIPTIONS: dict[NetworkState, str] = {
    NetworkState.ONLINE: "Network and gateway are healthy.",
    NetworkState.DEGRADED: "Probes are slow but the gateway is reachable.",
    NetworkState.GATEWAY_UNREACHABLE: "The gateway is unreachable.",
    NetworkState.OFFLINE: "No network link.",
}


def canonical_state(state: NetworkState | str) -> NetworkState:
    return NetworkState(state)
