"""McpConnectionTracker — drives per-server McpConnection machines from the
workspace MCP lifecycle, and publishes ``mcp.*`` facts on state change.

``_MCPLifecycleManager`` emits bare connection signals per ``(workspace_id,
alias)`` — "connect_requested", "handshake_ok", "handshake_error",
"disconnect_requested" — with no bus/state-machine knowledge. This tracker owns
one pure ``McpConnection`` machine per server and maps signals to transitions,
publishing ``McpServerConnected`` / ``McpServerFailed`` / ``McpServerDisconnected``
facts (consumed by the mcp saga to invalidate affected agents).

Signals may arrive unordered or repeat (e.g. a re-connect of an already-connected
server), so each is applied via ``transition_if`` guarded on valid source states
— an invalid edge is a no-op, never an error.
"""

from __future__ import annotations

import structlog
from local_runtime.mcp.publisher import McpPublisher
from local_runtime.state_machines.mcpconnection.events import McpConnectionEvent
from local_runtime.state_machines.mcpconnection.machine import McpConnection
from local_runtime.state_machines.mcpconnection.states import McpConnectionState

logger = structlog.get_logger(__name__)

_S = McpConnectionState
# signal name -> (event, allowed source states)
_SIGNAL_TO_EVENT: dict[str, tuple[McpConnectionEvent, tuple[McpConnectionState, ...]]] = {
    "connect_requested": (
        McpConnectionEvent.CONNECT_REQUESTED,
        (_S.DISCONNECTED, _S.FAILED),
    ),
    "handshake_ok": (McpConnectionEvent.HANDSHAKE_OK, (_S.CONNECTING,)),
    "handshake_error": (McpConnectionEvent.HANDSHAKE_ERROR, (_S.CONNECTING,)),
    "ping_timeout": (McpConnectionEvent.PING_TIMEOUT, (_S.CONNECTED,)),
    "ping_ok": (McpConnectionEvent.PING_OK, (_S.DEGRADED,)),
    "error_threshold": (McpConnectionEvent.ERROR_THRESHOLD, (_S.DEGRADED,)),
    "backoff_elapsed": (McpConnectionEvent.BACKOFF_ELAPSED, (_S.FAILED,)),
    "disconnect_requested": (
        McpConnectionEvent.DISCONNECT_REQUESTED,
        (_S.CONNECTING, _S.CONNECTED, _S.DEGRADED, _S.FAILED),
    ),
}


class _Owner:
    def __init__(self) -> None:
        self._state = McpConnectionState.DISCONNECTED


class McpConnectionTracker:
    """One McpConnection machine per (workspace_id, alias); publishes facts."""

    def __init__(self, *, publisher: McpPublisher) -> None:
        self._publisher = publisher
        self._machines: dict[tuple[str, str], McpConnection] = {}
        # Scopes whose LAST published fact was server_failed: a long-down
        # server cycles FAILED->CONNECTING->FAILED on every backed-off
        # reconnect attempt, and each publish carries a fresh sequence (the
        # saga dedup can't catch it) — without this, every attempt re-fires
        # McpServerFailed and re-invalidates agents (all workspaces, for
        # global-scope servers) for as long as the server stays down.
        self._failed_published: set[tuple[str, str]] = set()

    def state(self, workspace_id: str, alias: str) -> McpConnectionState:
        machine = self._machines.get((workspace_id, alias))
        return machine.state if machine else McpConnectionState.DISCONNECTED

    async def on_signal(
        self, workspace_id: str, alias: str, signal: str, *, error: str = ""
    ) -> None:
        mapping = _SIGNAL_TO_EVENT.get(signal)
        if mapping is None:
            logger.debug("Unknown mcp signal ignored", alias=alias, signal=signal)
            return
        event, allowed = mapping
        key = (workspace_id, alias)
        machine = self._machines.get(key)
        if machine is None:
            machine = McpConnection(_Owner())
            self._machines[key] = machine

        moved = await machine.transition_if(event, allowed_sources=allowed)
        if not moved:
            return
        after = machine.state
        self._publish_for_state(workspace_id, alias, after, error)

    def _publish_for_state(
        self,
        workspace_id: str,
        alias: str,
        state: McpConnectionState,
        error: str,
    ) -> None:
        key = (workspace_id, alias)
        if state is McpConnectionState.FAILED:
            if key in self._failed_published:
                logger.debug(
                    "Suppressing repeat server_failed",
                    workspace_id=workspace_id,
                    alias=alias,
                    error=error,
                )
                return
            self._failed_published.add(key)
            self._publisher.server_failed(
                workspace_id=workspace_id, alias=alias, error=error
            )
            return
        # Only a PUBLISHED non-failed fact re-arms failure publishing —
        # the silent FAILED->CONNECTING hop of a retry must not.
        if state is McpConnectionState.CONNECTED:
            self._failed_published.discard(key)
            self._publisher.server_connected(workspace_id=workspace_id, alias=alias)
        elif state is McpConnectionState.DEGRADED:
            self._failed_published.discard(key)
            self._publisher.server_degraded(workspace_id=workspace_id, alias=alias)
        elif state is McpConnectionState.DISCONNECTED:
            self._failed_published.discard(key)
            self._publisher.server_disconnected(workspace_id=workspace_id, alias=alias)
