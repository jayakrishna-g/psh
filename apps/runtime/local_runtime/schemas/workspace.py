"""Workspace API schemas."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, StrictBool

from local_runtime.schemas.common import LocalToolSummary


class WorkspaceCreateRequest(BaseModel):
    workspace_root: str
    workspace_key: str | None = None
    cwd: str | None = None
    client_context: dict[str, Any] | None = None
    mcp_config_path: str | None = None
    # Explicit null expects no marker; omission retains ordinary registration.
    expected_archive_updated_at: str | None = Field(default=None, max_length=100)
    restore_archived: StrictBool = False


class WorkspaceRow(BaseModel):
    """Pydantic view of a ``workspace`` table row."""

    id: str
    workspace_root: str
    workspace_key: str | None = None
    worktree: dict[str, Any] | None = None
    cwd: str | None = None
    client_context: dict[str, Any] = Field(default_factory=dict)
    mcp_config_path: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    last_accessed_at: str | None = None


class WorkspaceSummary(BaseModel):
    workspace_id: str
    workspace_root: str
    workspace_key: str | None = None
    cwd: str | None = None
    mcp_config_path: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    last_accessed_at: str | None = None


class WorkspaceDetail(WorkspaceSummary):
    tools: list[LocalToolSummary] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class WorkspaceDisposeRequest(BaseModel):
    force: bool = False


class WorkspaceDisposeResult(BaseModel):
    status: Literal["disposed", "requires_confirmation"]
    reason: Literal["active_agents"] | None = None
    active_agent_count: int = 0
