"""MCP API schemas."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, Field


class McpServerEntry(BaseModel):
    command: str | None = None
    args: list[str] = []
    env: dict[str, str] = {}
    url: str | None = Field(default=None, validation_alias=AliasChoices("url", "serverUrl"))
    tool_prefix: str | None = None
    required: bool = False


class RuntimeMcpServerEntry(BaseModel):
    id: str
    server_id: str
    name: str | None = None
    display_name: str
    description: str | None = None
    category: str | None = None
    tags: list[str] = Field(default_factory=list)
    author: str | None = None
    source: str = "runtime"
    transport: str | None = None
    service_category: str | None = None
    server_type: str | None = None
    url: str | None = None
    endpoint_url: str | None = None
    enabled: bool = False
    enabled_by_default: bool = True
    runtime_managed: bool = True
    readonly: bool = True
    listed_in_marketplace: bool = True
    unavailable_reason: str | None = None


class McpConfigResponse(BaseModel):
    workspace_root: str | None = None
    scope: Literal["workspace", "global"] = "workspace"
    config_path: str
    mcp_servers: dict[str, McpServerEntry]
    runtime_mcp_servers: list[RuntimeMcpServerEntry] = Field(default_factory=list)
    enabled_mcp_servers: list[RuntimeMcpServerEntry] = Field(default_factory=list)


class UpdateMcpServerRequest(BaseModel):
    alias: str
    entry: McpServerEntry
    catalog_resource_id: str | None = None
    catalog_source: str | None = None
    catalog_metadata: dict[str, Any] = Field(default_factory=dict)


class BulkUpdateRequest(BaseModel):
    mcp_servers: dict[str, McpServerEntry]
