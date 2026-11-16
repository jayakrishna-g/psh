"""Workspace domain event router (saga).

Reacts to workspace-domain facts and notifies connected clients. Only a skills
change invalidates here: ``workspace.config_changed`` is published after
``Workspace.refresh`` already invalidated what has no other signal (skills,
permissions, subagents), and MCP servers and AGENTS.md are re-checked by every
agent at the start of its next turn (``ChatAgent._check_inputs``), which rebuilds
exactly the chats they changed — a blanket pass here would rebuild every chat in
the workspace (every workspace, for a global ``mcp.json`` edit). Socket.IO is *one subscriber* here — decoupled from
the producers via the bus.

Named ``events_router`` to avoid colliding with ``workspace/router.py`` (the
FastAPI HTTP routes). Handlers are declarative and stateless: services arrive
via ``Depends`` and are wired at the composition root; idempotency state lives
in the injected ``SagaDedup``. Handlers return ``None``.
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
from local_runtime.schemas.mcp_events import GLOBAL_MCP_SCOPE
from local_runtime.schemas.workspace_events import (
    WORKSPACE_DOMAIN,
    WorkspaceConfigChanged,
    WorkspaceMcpConfigChanged,
    WorkspaceMcpServerError,
    WorkspaceSkillsChanged,
)

workspace_events = EventRouter(domain=WORKSPACE_DOMAIN)


async def _invalidate_and_notify(
    workspace_id: str,
    sequence: int,
    manager: Any,
    emit_socket: SocketEmitter,
    dedup: SagaDedup,
    *,
    invalidate: bool,
) -> None:
    if not dedup.first_time(WORKSPACE_DOMAIN, workspace_id, sequence):
        return
    if workspace_id == GLOBAL_MCP_SCOPE:
        # Global MCP config changes affect every active workspace; clients
        # filter by workspace_id, so fan the broadcast out per workspace.
        targets = list(manager.workspace_registry.active_workspace_ids())
    else:
        targets = [workspace_id]
    for target in targets:
        if invalidate:
            manager.invalidate_workspace(target)
        await emit_socket.broadcast(
            "workspace_config_changed", {"workspace_id": target, "tools": []}
        )


@workspace_events.on(WorkspaceConfigChanged)
async def on_config_changed(
    event: WorkspaceConfigChanged,
    manager: Annotated[Any, Depends(get_session_manager)],
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    await _invalidate_and_notify(
        event.workspace_id, event.sequence, manager, emit_socket, dedup,
        invalidate=False,
    )


@workspace_events.on(WorkspaceSkillsChanged)
async def on_skills_changed(
    event: WorkspaceSkillsChanged,
    manager: Annotated[Any, Depends(get_session_manager)],
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    await _invalidate_and_notify(
        event.workspace_id, event.sequence, manager, emit_socket, dedup,
        invalidate=True,
    )


@workspace_events.on(WorkspaceMcpConfigChanged)
async def on_mcp_config_changed(
    event: WorkspaceMcpConfigChanged,
    manager: Annotated[Any, Depends(get_session_manager)],
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    await _invalidate_and_notify(
        event.workspace_id, event.sequence, manager, emit_socket, dedup,
        invalidate=False,
    )


@workspace_events.on(WorkspaceMcpServerError)
async def on_mcp_server_error(
    event: WorkspaceMcpServerError,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    if not dedup.first_time(
        WORKSPACE_DOMAIN, f"{event.workspace_id}:{event.server_alias}", event.sequence
    ):
        return
    await emit_socket.broadcast(
        "mcp.error",
        {
            "workspace_id": event.workspace_id,
            "server": event.server_alias,
            "error": event.error,
        },
    )
