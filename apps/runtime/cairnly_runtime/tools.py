"""Custom-tool helpers for the Cairnly runtime SDK."""

from __future__ import annotations

import inspect
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from cairnly_runtime.types import CairnlyConfigurationError


@dataclass(slots=True)
class SdkMcpTool:
    """Importable Python callable exposed as an SDK MCP tool."""

    name: str
    description: str | None
    input_schema: dict[str, Any] | None
    fn: Callable[..., Any]
    annotations: dict[str, Any] | None = None

    @property
    def import_path(self) -> str:
        return _callable_import_path(self.fn)

    def manifest_entry(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "input_schema": self.input_schema,
            "import_path": self.import_path,
            "annotations": self.annotations,
        }


@dataclass(slots=True)
class SdkMcpServerConfig:
    """SDK-authored MCP server config consumed by :class:`CairnlyAgent`."""

    name: str
    tools: list[SdkMcpTool] = field(default_factory=list)
    version: str = "1.0.0"
    alias: str | None = None
    required: bool = True
    env: dict[str, str] = field(default_factory=dict)

    @property
    def server_alias(self) -> str:
        return self.alias or _safe_alias(self.name)

    def manifest(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "version": self.version,
            "tools": [tool.manifest_entry() for tool in self.tools],
        }


def tool(
    name: str,
    description: str | None = None,
    input_schema: dict[str, Any] | None = None,
    *,
    annotations: dict[str, Any] | None = None,
) -> Callable[[Callable[..., Any]], SdkMcpTool]:
    """Decorate an importable function as an SDK MCP tool."""

    def _decorator(fn: Callable[..., Any]) -> SdkMcpTool:
        _callable_import_path(fn)
        return SdkMcpTool(
            name=name,
            description=description,
            input_schema=input_schema,
            fn=fn,
            annotations=dict(annotations) if annotations is not None else None,
        )

    return _decorator


def create_sdk_mcp_server(
    *,
    name: str,
    tools: list[SdkMcpTool] | None = None,
    version: str = "1.0.0",
    alias: str | None = None,
    required: bool = True,
    env: dict[str, str] | None = None,
) -> SdkMcpServerConfig:
    """Create an SDK MCP server config for ``CairnlyAgent(..., sdk_mcp_servers=...)``."""

    return SdkMcpServerConfig(
        name=name,
        tools=list(tools or []),
        version=str(version),
        alias=alias,
        required=required,
        env=dict(env or {}),
    )


def _safe_alias(name: str) -> str:
    alias = re.sub(r"[^A-Za-z0-9_.-]+", "-", name.strip()).strip("-")
    return alias or "sdk-tools"


def _callable_import_path(fn: Callable[..., Any]) -> str:
    module = getattr(fn, "__module__", None)
    qualname = getattr(fn, "__qualname__", None)
    if not isinstance(module, str) or not module:
        raise CairnlyConfigurationError("SDK MCP tools must be importable functions.")
    if not isinstance(qualname, str) or not qualname or "<locals>" in qualname:
        raise CairnlyConfigurationError(
            "SDK MCP tools must be top-level importable functions."
        )
    if inspect.ismethod(fn):
        raise CairnlyConfigurationError("SDK MCP tools must be functions, not bound methods.")
    return f"{module}:{qualname}"
