"""Events for the McpConnection state machine."""

from __future__ import annotations

from enum import StrEnum


class McpConnectionEvent(StrEnum):
    CONNECT_REQUESTED = "connect_requested"
    HANDSHAKE_OK = "handshake_ok"
    HANDSHAKE_ERROR = "handshake_error"
    PING_TIMEOUT = "ping_timeout"
    PING_OK = "ping_ok"
    ERROR_THRESHOLD = "error_threshold"
    BACKOFF_ELAPSED = "backoff_elapsed"
    DISCONNECT_REQUESTED = "disconnect_requested"
