"""Workspace CRUD routes.

Workspaces are first-class entities. Clients call ``POST /api/workspaces``
once at startup to register their workspace, then use the returned
``workspace_id`` as a path param for all chat-scoped routes.
"""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

import structlog
from fastapi import APIRouter, Body, HTTPException
from pydantic import BaseModel, ConfigDict, StrictBool
from starlette.concurrency import run_in_threadpool

from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.deps import (
    SessionManagerOptionalDep,
    SettingsDep,
    WorkspaceRegistryDep,
    WorkspaceStoreDep,
    workspace_not_found,
)
from local_runtime.manager.archives import WorkspaceArchiveConflict, archive_state
from local_runtime.manager.archives import register_workspace as register_restorable_workspace
from local_runtime.persistence.files.file_layout import workspace_dir
from local_runtime.schemas.common import LocalToolSummary
from local_runtime.schemas.workspace import (
    WorkspaceCreateRequest,
    WorkspaceDetail,
    WorkspaceDisposeRequest,
    WorkspaceDisposeResult,
    WorkspaceRow,
    WorkspaceSummary,
)
from local_runtime.workspace.project_settings import (
    merge_project_settings,
    read_project_settings,
)
from local_runtime.workspace.registry import WorkspaceRegistry

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/workspaces", tags=["workspaces"])


def _summary_from_row(row: WorkspaceRow) -> WorkspaceSummary:
    return WorkspaceSummary(
        workspace_id=row.id,
        workspace_root=row.workspace_root,
        workspace_key=row.workspace_key,
        cwd=row.cwd,
        mcp_config_path=row.mcp_config_path,
        created_at=row.created_at,
        updated_at=row.updated_at,
        last_accessed_at=row.last_accessed_at,
    )


async def _live_tools_and_warnings(
    registry: WorkspaceRegistry,
    row: WorkspaceRow,
) -> tuple[list[LocalToolSummary], list[str]]:
    """Pull tools/warnings from a cached workspace if one exists.

    Does NOT force-create — registration is cheap on purpose; MCP warm-up
    happens lazily when a chat actually sends a message. Empty lists if
    nothing is cached.
    """
    try:
        workspace = await registry.get(row.id)
    except Exception:  # pragma: no cover — defensive
        return [], []
    if workspace is None:
        return [], []
    tools: list[LocalToolSummary] = []
    warnings: list[str] = []
    get_tools = getattr(workspace, "get_tools", None)
    if callable(get_tools):
        try:
            for raw in get_tools():
                try:
                    tools.append(LocalToolSummary.model_validate(raw))
                except Exception:
                    continue
        except Exception:
            pass
    warning_source = getattr(workspace, "warnings", None)
    if isinstance(warning_source, list):
        warnings = [str(w) for w in warning_source]
    return tools, warnings


@router.post("", response_model=WorkspaceDetail, operation_id="register_workspace")
async def register_workspace(
    store: WorkspaceStoreDep,
    registry: WorkspaceRegistryDep,
    manager: SessionManagerOptionalDep,
    body: WorkspaceCreateRequest,
) -> WorkspaceDetail:
    """Register or upsert a workspace. Returns workspace details + cached tools."""
    if manager is not None:
        user_id, _ = await manager.auth.effective_identity()
        try:
            row = await register_restorable_workspace(manager.manager_thread, user_id, body)
        except WorkspaceArchiveConflict as error:
            raise HTTPException(status_code=409, detail={"code": error.code, "message": str(error)}) from error
        except (PermissionError, ValueError) as error:
            raise HTTPException(status_code=403 if isinstance(error, PermissionError) else 422, detail=str(error)) from error
    else:
        if "expected_archive_updated_at" in body.model_fields_set or body.restore_archived:
            raise HTTPException(status_code=503, detail="Runtime workspace lifecycle unavailable")
        row = await store.upsert(
            body.workspace_root, workspace_key=body.workspace_key, cwd=body.cwd,
            client_context=body.client_context, mcp_config_path=body.mcp_config_path,
        )
    summary = _summary_from_row(row)
    tools, warnings = await _live_tools_and_warnings(registry, row)
    return WorkspaceDetail(
        **summary.model_dump(),
        tools=tools,
        warnings=warnings,
    )


class WorkspaceArchiveState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    archived: StrictBool
    # Desktop removal: archive first, then stop this user's admitted work.
    # Without force, a running turn reverts the archive and asks to confirm.
    stop_workers: StrictBool = False
    force: StrictBool = False


@router.get("/{workspace_id}/archive-state", operation_id="get_workspace_archive_state")
async def get_workspace_archive_state(workspace_id: str, manager: SessionManagerOptionalDep) -> dict[str, Any]:
    if manager is None:
        raise HTTPException(status_code=503, detail="Runtime workspace lifecycle unavailable")
    user_id, _ = await manager.auth.effective_identity()
    try:
        return await archive_state(manager.manager_thread, user_id, workspace_id)
    except PermissionError as error:
        raise HTTPException(status_code=403, detail=str(error)) from error
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Workspace not found") from error


@router.post("/{workspace_id}/archive-state", operation_id="sync_workspace_archive")
async def sync_workspace_archive(workspace_id: str, body: WorkspaceArchiveState, manager: SessionManagerOptionalDep) -> dict[str, Any]:
    if manager is None:
        raise HTTPException(status_code=503, detail="Runtime workspace lifecycle unavailable")
    user_id, _ = await manager.auth.effective_identity()
    try:
        return await manager.manager_thread.sync_workspace_archive(
            user_id, workspace_id, archived=body.archived, stop_workers=body.stop_workers, force=body.force,
        )
    except PermissionError as error:
        raise HTTPException(status_code=403, detail=str(error)) from error
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Workspace not found") from error
    except ActiveWorkspaceAgentsError as error:
        raise HTTPException(status_code=409, detail={
            "code": "workspace_active_agents", "message": str(error),
            "active_agent_count": error.active_agent_count,
        }) from error
    except WorkspaceArchiveConflict as error:
        raise HTTPException(status_code=409, detail={"code": error.code, "message": str(error)}) from error
    except (ValueError, TimeoutError) as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.get("", response_model=list[WorkspaceSummary], operation_id="list_workspaces")
async def list_workspaces(store: WorkspaceStoreDep) -> list[WorkspaceSummary]:
    rows = await store.list()
    return [_summary_from_row(row) for row in rows]


@router.get("/{workspace_id}", response_model=WorkspaceDetail, operation_id="get_workspace")
async def get_workspace(
    workspace_id: str,
    store: WorkspaceStoreDep,
    registry: WorkspaceRegistryDep,
) -> WorkspaceDetail:
    try:
        row = await store.get(workspace_id)
    except KeyError:
        raise await workspace_not_found(store, workspace_id) from None
    summary = _summary_from_row(row)
    tools, warnings = await _live_tools_and_warnings(registry, row)
    return WorkspaceDetail(
        **summary.model_dump(),
        tools=tools,
        warnings=warnings,
    )


async def _require_workspace(store: WorkspaceStoreDep, workspace_id: str) -> None:
    try:
        await store.get(workspace_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Workspace not found") from exc


@router.get("/{workspace_id}/settings", operation_id="get_workspace_settings")
async def get_workspace_settings(
    workspace_id: str,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
) -> dict[str, Any]:
    """The project's settings document (``{}`` until something is saved)."""
    await _require_workspace(store, workspace_id)
    return await run_in_threadpool(read_project_settings, settings.resolved_data_dir, workspace_id)


@router.patch("/{workspace_id}/settings", operation_id="update_workspace_settings")
async def update_workspace_settings(
    workspace_id: str,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
    patch: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Merge top-level keys into the project's settings; ``null`` removes a key."""
    await _require_workspace(store, workspace_id)
    try:
        return await run_in_threadpool(
            merge_project_settings, settings.resolved_data_dir, workspace_id, patch
        )
    except ValueError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc


@router.post(
    "/{workspace_id}/dispose",
    response_model=WorkspaceDisposeResult,
    operation_id="dispose_workspace",
)
async def dispose_workspace(
    workspace_id: str,
    registry: WorkspaceRegistryDep,
    manager: SessionManagerOptionalDep,
    body: WorkspaceDisposeRequest | None = None,
) -> WorkspaceDisposeResult:
    """Close live workspace resources without deleting chats or registration."""
    force = body.force if body is not None else False
    if manager is not None:
        try:
            user_id, _ = await manager.auth.effective_identity()
            await manager.manager_thread._workspace(
                user_id, workspace_id, allow_archived=True, require_feature=False,
            )
            # A shared folder is disposed per actor; another user's workers keep running.
            closed_chats = await manager.quiesce_workspace(workspace_id, force=force, user_id=user_id)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Workspace not found") from exc
        except ActiveWorkspaceAgentsError as exc:
            return WorkspaceDisposeResult(
                status="requires_confirmation",
                reason="active_agents",
                active_agent_count=exc.active_agent_count,
            )
        except TimeoutError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        logger.info(
            "Quiesced live workspace",
            workspace_id=workspace_id,
            closed_chats=closed_chats,
        )
    elif await registry.dispose(workspace_id):
        logger.info("Disposed live workspace", workspace_id=workspace_id)
    return WorkspaceDisposeResult(status="disposed")


def _remove_workspace_data(data_root: Path, workspace_id: str) -> None:
    """Delete what the runtime keeps on disk for a workspace — its chats,
    memory and settings — never anything outside its own data folder."""
    folder = workspace_dir(data_root, workspace_id).resolve()
    if folder.parent == (data_root / "workspaces").resolve():
        shutil.rmtree(folder, ignore_errors=True)


@router.delete("/{workspace_id}", status_code=204, operation_id="delete_workspace")
async def delete_workspace(
    workspace_id: str,
    store: WorkspaceStoreDep,
    registry: WorkspaceRegistryDep,
    settings: SettingsDep,
) -> None:
    """Delete workspace + cascade-delete its chats, with the files the runtime
    kept for it. Disposes the live workspace. The project folder is untouched."""
    try:
        await store.get(workspace_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Workspace not found") from exc
    if await registry.dispose(workspace_id):
        logger.info("Disposed live workspace on delete", workspace_id=workspace_id)
    await store.delete(workspace_id)
    await run_in_threadpool(_remove_workspace_data, settings.resolved_data_dir, workspace_id)
