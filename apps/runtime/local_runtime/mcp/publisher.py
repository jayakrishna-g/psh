"""Typed publisher for MCP-domain facts (scope = workspace_id:alias)."""

from __future__ import annotations

from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.schemas.mcp_events import (
    McpServerConnected,
    McpServerDegraded,
    McpServerDisconnected,
    McpServerFailed,
    mcp_scope,
)


class McpPublisher(DomainPublisher):
    def server_connected(self, *, workspace_id: str, alias: str) -> McpServerConnected:
        return self._emit(
            McpServerConnected(
                scope_key=mcp_scope(workspace_id, alias),
                workspace_id=workspace_id,
                alias=alias,
            )
        )

    def server_degraded(self, *, workspace_id: str, alias: str) -> McpServerDegraded:
        return self._emit(
            McpServerDegraded(
                scope_key=mcp_scope(workspace_id, alias),
                workspace_id=workspace_id,
                alias=alias,
            )
        )

    def server_failed(
        self, *, workspace_id: str, alias: str, error: str = ""
    ) -> McpServerFailed:
        return self._emit(
            McpServerFailed(
                scope_key=mcp_scope(workspace_id, alias),
                workspace_id=workspace_id,
                alias=alias,
                error=error,
            )
        )

    def server_disconnected(
        self, *, workspace_id: str, alias: str
    ) -> McpServerDisconnected:
        return self._emit(
            McpServerDisconnected(
                scope_key=mcp_scope(workspace_id, alias),
                workspace_id=workspace_id,
                alias=alias,
            )
        )
