"""Runtime endpoint for the desktop-owned hidden MCP handoff.

Normally the desktop spawns the runtime with the host's URL/token already in the
environment. In dev-attach mode the runtime is already up when the desktop's MCP
host starts — and it starts on a fresh ephemeral port with a fresh token every
launch — so the desktop pushes the connection here instead, and re-pushes it on
an interval.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog
from fastapi import APIRouter
from local_runtime.chat.sessions import SessionManager
from local_runtime.deps import SessionManagerDep
from pydantic import BaseModel, Field

if TYPE_CHECKING:
    from local_runtime.mcp.desktop import DesktopMcpHost

router = APIRouter(prefix="/api/desktop-mcp", tags=["desktop-mcp"])
logger = structlog.get_logger(__name__)


class DesktopMcpConfigRequest(BaseModel):
    url: str = Field(min_length=1)
    token: str = Field(min_length=1)


class DesktopMcpConfigResponse(BaseModel):
    ok: bool
    configured: bool
    changed: bool
    invalidated_agents: int


@router.post("/config", response_model=DesktopMcpConfigResponse)
async def configure_desktop_mcp(
    payload: DesktopMcpConfigRequest,
    manager: SessionManagerDep,
) -> DesktopMcpConfigResponse:
    desktop = _desktop_host(manager)
    if desktop is None:
        # No global MCP service (bare/test wiring): nothing owns the connection.
        return DesktopMcpConfigResponse(
            ok=False, configured=False, changed=False, invalidated_agents=0
        )

    was_attached = desktop.configured
    changed = desktop.set_connection(url=payload.url, token=payload.token)

    # A RESTART needs nothing: live connections resolve the endpoint per request,
    # so they retarget themselves to the new port/token on their next tool call.
    #
    # A FIRST ATTACHMENT does. Agents built while no desktop existed have no
    # desktop toolset at all — there is nothing to retarget — so they must
    # rebuild to gain the capability.
    invalidated_agents = 0
    if changed and not was_attached:
        invalidated_agents = manager.invalidate_all_agents()

    log_configured = logger.info if changed else logger.debug
    log_configured(
        "desktop_mcp_configured",
        url=payload.url,
        changed=changed,
        first_attachment=changed and not was_attached,
        invalidated_agents=invalidated_agents,
    )
    return DesktopMcpConfigResponse(
        ok=True,
        configured=True,
        changed=changed,
        invalidated_agents=invalidated_agents,
    )


def _desktop_host(manager: SessionManager) -> DesktopMcpHost | None:
    global_mcp = getattr(manager, "global_mcp", None)
    return getattr(global_mcp, "desktop", None) if global_mcp is not None else None
