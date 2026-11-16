"""MCP domain event router (saga).

On ``mcp.server_failed`` / ``mcp.server_connected``, notify clients. Agents are
not invalidated here: each re-checks its MCP servers at the start of every turn
(``ChatAgent._check_inputs``) and rebuilds only when its own toolset changed —
a reconnect re-enters the same server object, so a dropped-and-revived server
rebuilds nothing, and a server a chat disabled never matters to it.
Idempotent per ``(scope, sequence)``; no-cycle (does not re-publish onto a
domain it listens to).
"""

from __future__ import annotations

from typing import Annotated, Any

from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.ports import SocketEmitter
from local_runtime.event_bus.providers import (
    get_saga_dedup,
    get_session_manager,
    get_socket_emitter,
)
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.mcp_events import (
    GLOBAL_MCP_SCOPE,
    MCP_DOMAIN,
    McpServerFailed,
    mcp_scope,
)

mcp_events = EventRouter(domain=MCP_DOMAIN)


def _target_workspace_ids(manager: Any, workspace_id: str) -> list[str]:
    """Global-pool facts fan out to every ACTIVE workspace: the reserved
    scope is not a real workspace, and clients filter by workspace_id, so a
    literal "global" payload would be dropped on the floor."""
    if workspace_id == GLOBAL_MCP_SCOPE:
        return list(manager.workspace_registry.active_workspace_ids())
    return [workspace_id]


@mcp_events.on(McpServerFailed)
async def on_server_failed(
    event: McpServerFailed,
    manager: Annotated[Any, Depends(get_session_manager)],
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    scope = mcp_scope(event.workspace_id, event.alias)
    if not dedup.first_time(MCP_DOMAIN, scope, event.sequence):
        return
    for workspace_id in _target_workspace_ids(manager, event.workspace_id):
        await emit_socket.broadcast(
            "mcp.error",
            {
                "workspace_id": workspace_id,
                "server": event.alias,
                "error": event.error,
            },
        )
