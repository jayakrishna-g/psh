"""MCP-domain event facts (control plane). Scope key = ``{workspace_id}:{alias}``."""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.events import RuntimeEvent

MCP_DOMAIN = "mcp"

# Reserved scope id for the process-wide global MCP pool: its facts carry
# this instead of a workspace id, and the sagas fan the reaction out to
# every active workspace.
GLOBAL_MCP_SCOPE = "global"


def mcp_scope(workspace_id: str, alias: str) -> str:
    return f"{workspace_id}:{alias}"


class McpEvent(RuntimeEvent):
    domain: Literal["mcp"] = MCP_DOMAIN
    workspace_id: str
    alias: str


class McpServerConnected(McpEvent):
    type: Literal["mcp.server_connected"] = "mcp.server_connected"


class McpServerDegraded(McpEvent):
    type: Literal["mcp.server_degraded"] = "mcp.server_degraded"


class McpServerFailed(McpEvent):
    type: Literal["mcp.server_failed"] = "mcp.server_failed"
    error: str = ""


class McpServerDisconnected(McpEvent):
    type: Literal["mcp.server_disconnected"] = "mcp.server_disconnected"
