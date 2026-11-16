"""Workspace-domain event facts (control plane).

Published by the workspace watch/MCP producers; consumed by the workspace
router (saga) and the Socket.IO subscriber. Scope key is the ``workspace_id``.
"""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.events import RuntimeEvent

WORKSPACE_DOMAIN = "workspace"


class WorkspaceEvent(RuntimeEvent):
    """Base for workspace-domain facts (``scope_key`` is the workspace id)."""

    domain: Literal["workspace"] = WORKSPACE_DOMAIN
    workspace_id: str


class WorkspaceConfigChanged(WorkspaceEvent):
    """Watched config/instructions/MCP files for a workspace changed on disk."""

    type: Literal["workspace.config_changed"] = "workspace.config_changed"


class WorkspaceSkillsChanged(WorkspaceEvent):
    """The workspace's installed skills changed on disk."""

    type: Literal["workspace.skills_changed"] = "workspace.skills_changed"


class WorkspaceMcpConfigChanged(WorkspaceEvent):
    """The workspace's ``mcp.json`` changed on disk."""

    type: Literal["workspace.mcp_config_changed"] = "workspace.mcp_config_changed"


class WorkspaceMcpServerError(WorkspaceEvent):
    """An MCP server attached to the workspace reported a connection error."""

    type: Literal["workspace.mcp_server_error"] = "workspace.mcp_server_error"
    server_alias: str
    error: str
