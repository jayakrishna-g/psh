"""MCP runtime helpers.

Provides:
- config parsing for mcp.json (direct servers + registry-backed entries)
- discovery helpers for resolving MCP/REST endpoint URLs by registry service name
- elicitation handler for bridging MCP elicitation to WebSocket clients
- roots provider for dynamic workspace root management
- resource models for MCP server resources and MCP apps
"""

import importlib
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .config import (
        MCP_REGISTRY_URL_PREFIX,
        ParsedMCPConfig,
        load_mcp_config,
        resolve_mcp_config_path,
    )
    from .discovery import (
        resolve_service_endpoint,
        resolve_service_endpoint_sync,
    )
    from .elicitation import ElicitationHandler
    from .pool import MCPConnectionPool
    from .resources import McpAppInfo, ResourceContent, ResourceInfo
    from .roots import RootEntry, RootsProvider
    from .server import MCPServer, request_meta
    from .tool_context import (
        ARTIFACT_META_MARKER_KEY,
        CONTEXT_PAYLOAD_MARKER_KEY,
        CONTEXT_POLICY_EXCLUDE,
        CONTEXT_POLICY_INCLUDE,
        CONTEXT_POLICY_MARKER_KEY,
        CONTEXT_SUMMARY_MARKER_KEY,
        VALID_CONTEXT_POLICIES,
        attach_context_markers,
        attach_context_policy_marker,
        context_policy_includes,
        default_context_policy,
        default_context_summary,
        extract_artifact_meta,
        extract_context_markers,
        extract_context_policy_marker,
        parse_context_policy,
        render_context_summary,
        resolve_context_policy,
        strip_all_internal_markers,
        strip_artifact_meta,
        strip_context_markers,
        strip_context_policy_marker,
    )

# Resolved on first use (PEP 562). Importing one submodule, such as
# ``tool_context`` from ``cairnly_sdk.chat``, runs this package's init; importing
# every submodule here pulled the whole MCP client stack (mcp, fastmcp) into
# every process at startup, MCP or not.
_EXPORTS: dict[str, str] = {
    "MCP_REGISTRY_URL_PREFIX": "config",
    "ParsedMCPConfig": "config",
    "load_mcp_config": "config",
    "resolve_mcp_config_path": "config",
    "resolve_service_endpoint": "discovery",
    "resolve_service_endpoint_sync": "discovery",
    "ElicitationHandler": "elicitation",
    "MCPConnectionPool": "pool",
    "McpAppInfo": "resources",
    "ResourceContent": "resources",
    "ResourceInfo": "resources",
    "RootEntry": "roots",
    "RootsProvider": "roots",
    "MCPServer": "server",
    "request_meta": "server",
    "ARTIFACT_META_MARKER_KEY": "tool_context",
    "CONTEXT_PAYLOAD_MARKER_KEY": "tool_context",
    "CONTEXT_POLICY_EXCLUDE": "tool_context",
    "CONTEXT_POLICY_INCLUDE": "tool_context",
    "CONTEXT_POLICY_MARKER_KEY": "tool_context",
    "CONTEXT_SUMMARY_MARKER_KEY": "tool_context",
    "VALID_CONTEXT_POLICIES": "tool_context",
    "attach_context_markers": "tool_context",
    "attach_context_policy_marker": "tool_context",
    "context_policy_includes": "tool_context",
    "default_context_policy": "tool_context",
    "default_context_summary": "tool_context",
    "extract_artifact_meta": "tool_context",
    "extract_context_markers": "tool_context",
    "extract_context_policy_marker": "tool_context",
    "parse_context_policy": "tool_context",
    "render_context_summary": "tool_context",
    "resolve_context_policy": "tool_context",
    "strip_all_internal_markers": "tool_context",
    "strip_artifact_meta": "tool_context",
    "strip_context_markers": "tool_context",
    "strip_context_policy_marker": "tool_context",
}


def __getattr__(name: str) -> Any:
    module = _EXPORTS.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(importlib.import_module(f"{__name__}.{module}"), name)
    globals()[name] = value
    return value


__all__ = [
    "resolve_service_endpoint",
    "resolve_service_endpoint_sync",
    "MCP_REGISTRY_URL_PREFIX",
    "ParsedMCPConfig",
    "load_mcp_config",
    "resolve_mcp_config_path",
    "ElicitationHandler",
    "MCPConnectionPool",
    "McpAppInfo",
    "MCPServer",
    "request_meta",
    "ResourceContent",
    "ResourceInfo",
    "RootEntry",
    "RootsProvider",
    "ARTIFACT_META_MARKER_KEY",
    "CONTEXT_POLICY_MARKER_KEY",
    "CONTEXT_SUMMARY_MARKER_KEY",
    "CONTEXT_PAYLOAD_MARKER_KEY",
    "CONTEXT_POLICY_INCLUDE",
    "CONTEXT_POLICY_EXCLUDE",
    "VALID_CONTEXT_POLICIES",
    "parse_context_policy",
    "default_context_policy",
    "resolve_context_policy",
    "context_policy_includes",
    "default_context_summary",
    "render_context_summary",
    "attach_context_markers",
    "extract_context_markers",
    "extract_artifact_meta",
    "strip_artifact_meta",
    "strip_context_markers",
    "strip_all_internal_markers",
    "attach_context_policy_marker",
    "extract_context_policy_marker",
    "strip_context_policy_marker",
]
