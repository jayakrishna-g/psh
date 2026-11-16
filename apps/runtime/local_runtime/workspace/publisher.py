"""Typed publisher for workspace-domain facts.

The only public way to emit workspace events: producers call these
intention-revealing methods; the envelope is built internally and routed
through ``RuntimeEventApp.publish``.
"""

from __future__ import annotations

from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.schemas.workspace_events import (
    WorkspaceConfigChanged,
    WorkspaceMcpConfigChanged,
    WorkspaceMcpServerError,
    WorkspaceSkillsChanged,
)


class WorkspacePublisher(DomainPublisher):
    """Emits workspace-domain facts (scope = workspace_id)."""

    def config_changed(self, *, workspace_id: str) -> WorkspaceConfigChanged:
        return self._emit(
            WorkspaceConfigChanged(scope_key=workspace_id, workspace_id=workspace_id)
        )

    def skills_changed(self, *, workspace_id: str) -> WorkspaceSkillsChanged:
        return self._emit(
            WorkspaceSkillsChanged(scope_key=workspace_id, workspace_id=workspace_id)
        )

    def mcp_config_changed(self, *, workspace_id: str) -> WorkspaceMcpConfigChanged:
        return self._emit(
            WorkspaceMcpConfigChanged(scope_key=workspace_id, workspace_id=workspace_id)
        )

    def mcp_server_error(
        self, *, workspace_id: str, server_alias: str, error: str
    ) -> WorkspaceMcpServerError:
        return self._emit(
            WorkspaceMcpServerError(
                scope_key=workspace_id,
                workspace_id=workspace_id,
                server_alias=server_alias,
                error=error,
            )
        )
