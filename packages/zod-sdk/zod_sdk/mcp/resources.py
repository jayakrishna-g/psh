"""Pydantic models for MCP resources exposed to clients.

MCP servers can expose resources (files, documentation, UI apps, etc.)
via the resources protocol. These models represent the resource metadata
and content as surfaced to clients through the chat summary and WebSocket events.

Resources are accessed by agents via PydanticAI's ``MCPServer.list_resources()``
and ``MCPServer.read_resource()`` methods. These models are the client-facing
representation, not the raw MCP SDK types.
"""

from __future__ import annotations

from pydantic import BaseModel, Field


class ResourceInfo(BaseModel):
    """Summary of an MCP resource, included in chat info for client awareness."""

    uri: str = Field(description="Resource URI (e.g., file://, ui://, https://).")
    name: str = Field(description="Resource name.")
    title: str | None = Field(default=None, description="Human-readable title.")
    description: str | None = Field(default=None, description="What the resource represents.")
    mime_type: str | None = Field(default=None, description="MIME type if known.")
    size: int | None = Field(default=None, description="Size in bytes, if known.")
    server_alias: str = Field(description="Alias of the MCP server providing this resource.")


class ResourceContent(BaseModel):
    """Content of an MCP resource, returned when reading a resource."""

    uri: str = Field(description="Resource URI.")
    mime_type: str | None = Field(default=None, description="MIME type of the content.")
    text: str | None = Field(default=None, description="Text content (for text resources).")
    blob: str | None = Field(default=None, description="Base64-encoded binary content (for binary resources).")


class McpAppInfo(BaseModel):
    """Metadata for an MCP app (interactive UI served via ``ui://`` resources).

    Attached to tool results when the MCP server provides a UI component.
    Clients use this to render the app in a sandboxed iframe (web), WebviewPanel
    (VSCode), or show a text fallback (CLI).
    """

    resource_uri: str = Field(description="The ui:// URI for the app's HTML resource.")
    server_alias: str = Field(description="Alias of the MCP server hosting the app.")
    csp: list[str] | None = Field(default=None, description="Content-Security-Policy directives.")
    permissions: list[str] | None = Field(default=None, description="Requested permissions.")
