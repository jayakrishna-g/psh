"""MCP server configuration CRUD endpoints for the runtime daemon.

Reads and writes .cairnly/mcp.json for a given workspace root, and the global
``<user_data_dir>/mcp.json``. Workspace file changes are picked up by that
workspace's ``WorkspaceWatchLoop``; global file changes by the process-wide
``GlobalMcpService`` watcher, whose refresh fans out to every workspace.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

import structlog
from fastapi import APIRouter, HTTPException, Query
from local_runtime.deps import AuthFacadeDep, GatewayProxyDep
from local_runtime.mcp.defaults import runtime_default_mcp_metadata
from local_runtime.schemas.mcp import (
    BulkUpdateRequest,
    McpConfigResponse,
    McpServerEntry,
    RuntimeMcpServerEntry,
    UpdateMcpServerRequest,
)
from local_runtime.settings import data_dir

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/mcp", tags=["mcp"])

# ── helpers ──────────────────────────────────────────────────────────


def _mcp_config_path(workspace_root: str) -> Path:
    return Path(workspace_root).expanduser().resolve() / ".cairnly" / "mcp.json"


def _global_mcp_config_path() -> Path:
    return data_dir() / "mcp.json"


def _read_config_path(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"mcpServers": {}}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as exc:
        raise HTTPException(status_code=500, detail=f"Failed to read mcp.json: {exc}") from exc


def _write_config_path(path: Path, config: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to write mcp.json: {exc}") from exc


def _require_workspace(workspace_root: str | None) -> str:
    if not workspace_root or not workspace_root.strip():
        raise HTTPException(status_code=422, detail="workspace_root is required")
    resolved = str(Path(workspace_root).expanduser().resolve())
    if not Path(resolved).exists():
        raise HTTPException(status_code=404, detail=f"Workspace not found: {resolved}")
    return resolved


def _serialize_entry(entry: McpServerEntry) -> dict[str, Any]:
    """Strip defaults/None so stored ``mcp.json`` stays minimal."""
    return entry.model_dump(exclude_none=True, exclude_defaults=True)


def _servers_from_config(config: dict[str, Any]) -> dict[str, McpServerEntry]:
    raw_servers = config.get("mcpServers", {})
    servers: dict[str, McpServerEntry] = {}
    for alias, entry in raw_servers.items():
        try:
            servers[alias] = McpServerEntry.model_validate(entry)
        except Exception:
            servers[alias] = McpServerEntry()
    return servers


def _response_for_path(
    *,
    path: Path,
    config: dict[str, Any],
    scope: Literal["workspace", "global"],
    workspace_root: str | None = None,
    runtime_mcp_servers: list[dict[str, Any]] | None = None,
) -> McpConfigResponse:
    runtime_entries = [
        RuntimeMcpServerEntry.model_validate(entry)
        for entry in (runtime_mcp_servers or [])
    ]
    return McpConfigResponse(
        workspace_root=workspace_root,
        scope=scope,
        config_path=str(path),
        mcp_servers=_servers_from_config(config),
        runtime_mcp_servers=runtime_entries,
        enabled_mcp_servers=[entry for entry in runtime_entries if entry.enabled],
    )


async def _runtime_mcp_servers(auth: AuthFacadeDep) -> list[dict[str, Any]]:
    return runtime_default_mcp_metadata(
        authenticated_cairnly_user=await auth.get_authenticated_user()
    )


# ── endpoints ─────────────────────────────────────────────────────────


async def _record_mcp_download(
    gateway: GatewayProxyDep,
    *,
    resource_id: str,
    source: str,
    metadata: dict[str, Any] | None = None,
) -> None:
    body: dict[str, Any] = {
        "resource_type": "mcp_server",
        "resource_id": resource_id,
        "source": source,
    }
    if metadata:
        body["metadata"] = metadata
    try:
        await gateway.request_json(
            method="POST",
            path="/v1/store/downloads",
            json_body=body,
        )
    except Exception:
        logger.warning(
            "Failed to record MCP server download",
            resource_id=resource_id,
            source=source,
            exc_info=True,
        )


@router.get("/config", response_model=McpConfigResponse, operation_id="get_mcp_config")
async def get_mcp_config(
    auth: AuthFacadeDep,
    workspace_root: str = Query(..., description="Absolute path to the workspace root"),
) -> McpConfigResponse:
    """Read the current .cairnly/mcp.json for a workspace."""
    root = _require_workspace(workspace_root)
    path = _mcp_config_path(root)
    return _response_for_path(
        path=path,
        config=_read_config_path(path),
        scope="workspace",
        workspace_root=root,
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.get("/config/global", response_model=McpConfigResponse, operation_id="get_global_mcp_config")
async def get_global_mcp_config(auth: AuthFacadeDep) -> McpConfigResponse:
    """Read the current global ~/.cairnly/mcp.json."""
    path = _global_mcp_config_path()
    return _response_for_path(
        path=path,
        config=_read_config_path(path),
        scope="global",
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.put("/config", response_model=McpConfigResponse, operation_id="update_mcp_config")
async def update_mcp_config(
    auth: AuthFacadeDep,
    body: BulkUpdateRequest,
    workspace_root: str = Query(..., description="Absolute path to the workspace root"),
) -> McpConfigResponse:
    """Overwrite .cairnly/mcp.json with new server definitions."""
    root = _require_workspace(workspace_root)
    path = _mcp_config_path(root)
    existing = _read_config_path(path)

    mcp_servers = {alias: _serialize_entry(entry) for alias, entry in body.mcp_servers.items()}
    existing["mcpServers"] = mcp_servers
    _write_config_path(path, existing)
    logger.info("mcp.json updated", workspace_root=root, server_count=len(mcp_servers))

    return _response_for_path(
        path=path,
        config=existing,
        scope="workspace",
        workspace_root=root,
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.put("/config/global", response_model=McpConfigResponse, operation_id="update_global_mcp_config")
async def update_global_mcp_config(auth: AuthFacadeDep, body: BulkUpdateRequest) -> McpConfigResponse:
    """Overwrite global ~/.cairnly/mcp.json with new server definitions."""
    path = _global_mcp_config_path()
    existing = _read_config_path(path)
    existing["mcpServers"] = {alias: _serialize_entry(entry) for alias, entry in body.mcp_servers.items()}
    _write_config_path(path, existing)
    logger.info("global mcp.json updated", server_count=len(body.mcp_servers))
    return _response_for_path(
        path=path,
        config=existing,
        scope="global",
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.post("/config/servers", operation_id="add_mcp_server")
async def add_mcp_server(
    auth: AuthFacadeDep,
    gateway: GatewayProxyDep,
    body: UpdateMcpServerRequest,
    workspace_root: str = Query(..., description="Absolute path to the workspace root"),
) -> McpConfigResponse:
    """Add or update a single MCP server entry in .cairnly/mcp.json."""
    root = _require_workspace(workspace_root)
    path = _mcp_config_path(root)
    config = _read_config_path(path)
    mcp_servers = config.setdefault("mcpServers", {})
    mcp_servers[body.alias] = _serialize_entry(body.entry)
    _write_config_path(path, config)
    logger.info("MCP server added/updated", workspace_root=root, alias=body.alias)
    await _record_mcp_download(
        gateway,
        resource_id=body.catalog_resource_id or body.alias,
        source=body.catalog_source or "marketplace",
        metadata=body.catalog_metadata,
    )

    return _response_for_path(
        path=path,
        config=config,
        scope="workspace",
        workspace_root=root,
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.post("/config/global/servers", operation_id="add_global_mcp_server")
async def add_global_mcp_server(
    auth: AuthFacadeDep,
    gateway: GatewayProxyDep,
    body: UpdateMcpServerRequest,
) -> McpConfigResponse:
    """Add or update a single MCP server entry in global ~/.cairnly/mcp.json."""
    path = _global_mcp_config_path()
    config = _read_config_path(path)
    mcp_servers = config.setdefault("mcpServers", {})
    mcp_servers[body.alias] = _serialize_entry(body.entry)
    _write_config_path(path, config)
    logger.info("Global MCP server added/updated", alias=body.alias)
    await _record_mcp_download(
        gateway,
        resource_id=body.catalog_resource_id or body.alias,
        source=body.catalog_source or "marketplace",
        metadata=body.catalog_metadata,
    )
    return _response_for_path(
        path=path,
        config=config,
        scope="global",
        runtime_mcp_servers=await _runtime_mcp_servers(auth),
    )


@router.delete("/config/servers/{alias}", status_code=204, operation_id="remove_mcp_server")
def remove_mcp_server(
    alias: str,
    workspace_root: str = Query(..., description="Absolute path to the workspace root"),
) -> None:
    """Remove a single MCP server entry from .cairnly/mcp.json."""
    root = _require_workspace(workspace_root)
    path = _mcp_config_path(root)
    config = _read_config_path(path)
    mcp_servers = config.get("mcpServers", {})

    if alias not in mcp_servers:
        raise HTTPException(status_code=404, detail=f"Server '{alias}' not found in mcp.json")

    del mcp_servers[alias]
    config["mcpServers"] = mcp_servers
    _write_config_path(path, config)
    logger.info("MCP server removed", workspace_root=root, alias=alias)


@router.delete("/config/global/servers/{alias}", status_code=204, operation_id="remove_global_mcp_server")
def remove_global_mcp_server(alias: str) -> None:
    """Remove a single MCP server entry from global ~/.cairnly/mcp.json."""
    path = _global_mcp_config_path()
    config = _read_config_path(path)
    mcp_servers = config.get("mcpServers", {})
    if alias not in mcp_servers:
        raise HTTPException(status_code=404, detail=f"Server '{alias}' not found in global mcp.json")
    del mcp_servers[alias]
    config["mcpServers"] = mcp_servers
    _write_config_path(path, config)
    logger.info("Global MCP server removed", alias=alias)
