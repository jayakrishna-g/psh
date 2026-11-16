"""Workspace domain models for MCP tool discovery."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class LocalToolBinding:
    """Metadata for a tool discovered from an MCP server."""

    alias: str
    name: str
    description: str | None
    parameters: dict[str, Any]


@dataclass(slots=True)
class McpAppToolInfo:
    """UI resource advertised by an MCP tool definition."""

    resource_uri: str
    server_alias: str
