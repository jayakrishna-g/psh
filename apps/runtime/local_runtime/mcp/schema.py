"""The shapes of a direct MCP server entry in ``mcp.json``."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict


class StdioServerEntry(BaseModel):
    model_config = ConfigDict(extra="ignore")

    command: str
    args: list[str] = []
    env: dict[str, str] | None = None
    cwd: str | None = None


class HttpServerEntry(BaseModel):
    model_config = ConfigDict(extra="ignore")

    url: str
    headers: dict[str, str] | None = None
