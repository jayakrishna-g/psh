"""MCP App resource proxy routes."""

from __future__ import annotations

import base64
import binascii
import inspect
import json
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import structlog
from fastapi import APIRouter, HTTPException, Query, Request
from local_runtime.deps import WorkspaceRegistryDep
from pydantic import BaseModel

logger = structlog.get_logger(__name__)


class McpAppResourceResponse(BaseModel):
    html: str
    uri: str
    server_id: str
    workspace_id: str | None = None


class McpAppToolCallRequest(BaseModel):
    server_id: str
    tool_name: str
    arguments: dict[str, Any] = {}
    workspace_id: str | None = None
    chat_id: str | None = None


router = APIRouter(prefix="/api/mcp-apps", tags=["mcp-apps"])


async def _warm_workspace_from_store(
    registry: Any,
    workspace_id: str,
    request: Request,
) -> Any | None:
    """Create a live workspace registry entry for a registered workspace.

    Desktop can reopen persisted MCP app results before any chat agent has
    warmed the workspace. The MCP app proxy still needs the live workspace's
    MCP pool, so mirror the chat runtime builder's workspace warm-up path.
    """
    manager = getattr(request.app.state, "manager", None)
    workspace_store = getattr(manager, "workspace_store", None)
    settings = getattr(manager, "settings", None)
    chat_meta_store = getattr(manager, "chat_meta_store", None)

    get_required = getattr(workspace_store, "get_required", None)
    get_or_create = getattr(registry, "get_or_create", None)
    gateway_url = getattr(settings, "api_gateway_url", None)
    if not callable(get_required) or not callable(get_or_create) or not gateway_url:
        return None

    try:
        row = await get_required(workspace_id)
    except (KeyError, LookupError):
        return None

    data_root = getattr(chat_meta_store, "data_root", None)
    if data_root is None:
        data_root = getattr(settings, "resolved_data_dir", None)

    try:
        return await get_or_create(
            workspace_id=workspace_id,
            workspace_root=Path(row.workspace_root),
            gateway_url=gateway_url,
            mcp_config_path=Path(row.mcp_config_path) if row.mcp_config_path else None,
            user_data_dir=Path(data_root) if data_root is not None else None,
        )
    except Exception as exc:
        logger.warning(
            "Failed to warm MCP App workspace",
            workspace_id=workspace_id,
            error=str(exc),
        )
        raise HTTPException(
            status_code=502,
            detail=f"Workspace activation failed: {exc}",
        ) from exc


async def _workspace_candidates(
    registry: Any,
    workspace_id: str | None,
    request: Request,
) -> list[Any]:
    if workspace_id:
        workspace = await registry.get(workspace_id)
        if workspace is not None:
            return [workspace]
        workspace = await _warm_workspace_from_store(registry, workspace_id, request)
        return [workspace] if workspace is not None else []

    workspaces: list[Any] = []
    for candidate_id in registry.active_workspace_ids():
        workspace = await registry.get(candidate_id)
        if workspace is not None:
            workspaces.append(workspace)
    return workspaces


async def _read_resource_html(server: Any, uri: str) -> str | None:
    result = await server.read_resource(uri)
    return _coerce_resource_html(result)


async def _read_resource_html_with_fallback(server: Any, uri: str) -> tuple[str | None, str]:
    first_error: Exception | None = None
    try:
        html = await _read_resource_html(server, uri)
    except Exception as exc:
        first_error = exc
    else:
        if html is not None:
            return html, uri

    for candidate_uri in await _candidate_resource_uris(server, uri):
        if candidate_uri == uri:
            continue
        try:
            html = await _read_resource_html(server, candidate_uri)
        except Exception as exc:
            logger.debug(
                "Failed to fetch fallback MCP App resource",
                requested_uri=uri,
                candidate_uri=candidate_uri,
                error=str(exc),
            )
            continue
        if html is not None:
            return html, candidate_uri

    if first_error is not None:
        raise first_error
    return None, uri


def _coerce_resource_html(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(value, list):
        for item in value:
            html = _coerce_resource_html(item)
            if html is not None:
                return html
        return None

    if isinstance(value, dict):
        text = value.get("text")
        if isinstance(text, str):
            return text
        data = value.get("data")
        if isinstance(data, bytes):
            return _coerce_resource_html(data)
        blob = value.get("blob")
        if isinstance(blob, str):
            return _decode_resource_blob(blob)
        resource = value.get("resource")
        if isinstance(resource, dict):
            return _coerce_resource_html(resource)
        contents = value.get("contents")
        if isinstance(contents, list):
            return _coerce_resource_html(contents)
        return None

    data = getattr(value, "data", None)
    if isinstance(data, bytes):
        return _coerce_resource_html(data)

    text = getattr(value, "text", None)
    if isinstance(text, str):
        return text

    blob = getattr(value, "blob", None)
    if isinstance(blob, str):
        return _decode_resource_blob(blob)

    contents = getattr(value, "contents", None)
    if isinstance(contents, list):
        return _coerce_resource_html(contents)

    if hasattr(value, "model_dump"):
        try:
            dumped = value.model_dump()
        except Exception:
            dumped = None
        if isinstance(dumped, dict):
            return _coerce_resource_html(dumped)

    return None


def _decode_resource_blob(blob: str) -> str | None:
    try:
        return base64.b64decode(blob, validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None


async def _candidate_resource_uris(server: Any, requested_uri: str) -> list[str]:
    list_resources = getattr(server, "list_resources", None)
    if not callable(list_resources):
        return []
    try:
        resources = await list_resources()
    except Exception as exc:
        logger.debug(
            "Failed to list MCP App fallback resources",
            requested_uri=requested_uri,
            error=str(exc),
        )
        return []

    requested = urlsplit(requested_uri)
    ranked: list[tuple[int, int, str]] = []
    seen: set[str] = set()
    for index, resource in enumerate(_iter_resources(resources)):
        candidate_uri = _resource_uri(resource)
        if (
            candidate_uri is None
            or candidate_uri in seen
            or candidate_uri == requested_uri
        ):
            continue
        rank = _ui_resource_rank(requested, candidate_uri)
        if rank is None:
            continue
        ranked.append((rank, index, candidate_uri))
        seen.add(candidate_uri)

    ranked.sort()
    return [candidate_uri for _, _, candidate_uri in ranked]


def _iter_resources(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, list | tuple):
        return list(value)
    if isinstance(value, dict):
        resources = value.get("resources")
        if isinstance(resources, list | tuple):
            return list(resources)
        return [value]
    resources = getattr(value, "resources", None)
    if isinstance(resources, list | tuple):
        return list(resources)
    if hasattr(value, "model_dump"):
        try:
            dumped = value.model_dump()
        except Exception:
            dumped = None
        if isinstance(dumped, dict):
            return _iter_resources(dumped)
    return [value]


def _resource_uri(resource: Any) -> str | None:
    if isinstance(resource, str):
        return resource
    if isinstance(resource, dict):
        raw_uri = resource.get("uri")
        if raw_uri is not None:
            return str(raw_uri)
        nested = resource.get("resource")
        if nested is not None:
            return _resource_uri(nested)
        return None
    raw_uri = getattr(resource, "uri", None)
    if raw_uri is not None:
        return str(raw_uri)
    if hasattr(resource, "model_dump"):
        try:
            dumped = resource.model_dump()
        except Exception:
            dumped = None
        if isinstance(dumped, dict):
            return _resource_uri(dumped)
    return None


def _ui_resource_rank(requested: Any, candidate_uri: str) -> int | None:
    candidate = urlsplit(candidate_uri)
    if candidate.scheme != "ui":
        return None
    if requested.netloc and candidate.netloc != requested.netloc:
        return None

    if candidate.path == requested.path:
        return 0
    if _basename(candidate.path) == _basename(requested.path):
        return 1
    if candidate.path.endswith(".html"):
        return 2
    return 3


def _basename(path: str) -> str:
    return path.rsplit("/", 1)[-1]


async def _call_server_tool(
    server: Any,
    tool_name: str,
    arguments: dict[str, Any],
    metadata: dict[str, Any] | None,
) -> Any:
    direct_call_tool = getattr(server, "direct_call_tool", None)
    if not callable(direct_call_tool):
        raise RuntimeError("MCP server does not support direct tool calls.")
    if metadata:
        signature = inspect.signature(direct_call_tool)
        accepts_metadata = "metadata" in signature.parameters or any(
            parameter.kind is inspect.Parameter.VAR_KEYWORD
            for parameter in signature.parameters.values()
        )
        if accepts_metadata:
            return await direct_call_tool(tool_name, arguments, metadata=metadata)
    return await direct_call_tool(tool_name, arguments)


def _coerce_tool_call_result(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("content"), list):
        return value

    if isinstance(value, str):
        text = value
        structured_content = None
    else:
        structured_content = value
        try:
            text = json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(value)

    result: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
    if not isinstance(value, str):
        result["structuredContent"] = structured_content
    return result


def _resolve_app_server(
    request: Request, workspaces: list[Any], server_id: str
) -> tuple[Any | None, Any | None]:
    """Find the live server for an MCP App call: workspace pools first, then
    the process-wide global pool (global mcp.json servers no longer live in
    workspace pools after the pool split).

    Returns ``(server, owning_workspace)``; the workspace is ``None`` for a
    global-pool hit."""
    for workspace in workspaces:
        server = workspace.pool.get(server_id)
        if server is not None:
            return server, workspace
    global_mcp = getattr(request.app.state, "global_mcp", None)
    if global_mcp is None:
        return None, None
    # Respect shadowing: if any candidate workspace configures this alias
    # itself, its (possibly dead) server is authoritative — do not silently
    # answer from the global one with different credentials.
    for workspace in workspaces:
        if server_id in workspace.shadowed_global_aliases():
            return None, None
    return global_mcp.get_server(server_id), None


@router.post(
    "/tool-call",
    operation_id="post_mcp_app_tool_call",
)
async def post_mcp_app_tool_call(
    request: Request,
    registry: WorkspaceRegistryDep,
    body: McpAppToolCallRequest,
) -> dict[str, Any]:
    """Proxy a ``tools/call`` request from an MCP App to its backing server."""
    workspaces = await _workspace_candidates(registry, body.workspace_id, request)
    if not workspaces:
        raise HTTPException(status_code=404, detail="Workspace is not active.")

    server, _owner = _resolve_app_server(request, workspaces, body.server_id)
    if server is not None:
        try:
            metadata = {"chat_id": body.chat_id} if body.chat_id else None
            result = await _call_server_tool(
                server,
                body.tool_name,
                body.arguments,
                metadata,
            )
        except Exception as exc:
            logger.warning(
                "MCP App tool-call proxy failed",
                server_id=body.server_id,
                tool_name=body.tool_name,
                error=str(exc),
            )
            raise HTTPException(
                status_code=502,
                detail=f"MCP App tool call failed: {exc}",
            ) from exc
        return _coerce_tool_call_result(result)

    raise HTTPException(
        status_code=404,
        detail=f"MCP server not found for tool call: {body.server_id}",
    )


@router.get(
    "/resource",
    response_model=McpAppResourceResponse,
    operation_id="get_mcp_app_resource",
)
async def get_mcp_app_resource(
    request: Request,
    registry: WorkspaceRegistryDep,
    uri: str,
    server_id: str,
    workspace_id: str | None = Query(default=None),
) -> McpAppResourceResponse:
    """Proxy a ``ui://`` resource read from a connected workspace MCP server."""
    if not uri.startswith("ui://"):
        raise HTTPException(
            status_code=400,
            detail="MCP App resources must use ui:// URIs.",
        )

    workspaces = await _workspace_candidates(registry, workspace_id, request)
    if not workspaces:
        raise HTTPException(status_code=404, detail="Workspace is not active.")

    server, owner = _resolve_app_server(request, workspaces, server_id)
    if server is not None:
        try:
            html, resolved_uri = await _read_resource_html_with_fallback(server, uri)
        except Exception as exc:
            logger.warning(
                "Failed to fetch MCP App resource",
                server_id=server_id,
                uri=uri,
                error=str(exc),
            )
            raise HTTPException(
                status_code=502,
                detail=f"MCP App resource fetch failed: {exc}",
            ) from exc
        if html is None:
            logger.warning(
                "MCP App resource returned no renderable HTML",
                server_id=server_id,
                uri=uri,
            )
            raise HTTPException(
                status_code=404,
                detail=f"MCP App resource not found: {uri}",
            )
        if resolved_uri != uri:
            logger.info(
                "Resolved MCP App resource via advertised URI",
                server_id=server_id,
                requested_uri=uri,
                resolved_uri=resolved_uri,
            )
        return McpAppResourceResponse(
            html=html,
            uri=resolved_uri,
            server_id=server_id,
            workspace_id=(
                getattr(owner, "workspace_id", None)
                or workspace_id
                or getattr(workspaces[0], "workspace_id", None)
            ),
        )

    raise HTTPException(
        status_code=404,
        detail=f"MCP server not found for resource fetch: {server_id}",
    )
