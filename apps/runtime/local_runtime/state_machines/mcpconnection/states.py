"""States for the McpConnection state machine (per workspace:alias)."""

from __future__ import annotations

from enum import StrEnum


class McpConnectionState(StrEnum):
    DISCONNECTED = "disconnected"
    CONNECTING = "connecting"
    CONNECTED = "connected"
    DEGRADED = "degraded"
    FAILED = "failed"


STATE_DESCRIPTIONS: dict[McpConnectionState, str] = {
    McpConnectionState.DISCONNECTED: "No active connection to the MCP server.",
    McpConnectionState.CONNECTING: "Connection handshake is in progress.",
    McpConnectionState.CONNECTED: "Connected and serving tools.",
    McpConnectionState.DEGRADED: "Connected but failing health pings.",
    McpConnectionState.FAILED: "Connection failed; awaiting backoff before retry.",
}


def canonical_state(state: McpConnectionState | str) -> McpConnectionState:
    return McpConnectionState(state)
