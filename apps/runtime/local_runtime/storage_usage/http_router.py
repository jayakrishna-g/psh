"""Settings → Storage over HTTP: the report, a deeper look at one folder, the
worktrees Cairnly made, and removal jobs the desktop polls."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from local_runtime.chat.sessions import SessionManager
from local_runtime.persistence.sql.workspace_store import INTERNAL_WORKSPACE_KEY_PREFIX
from local_runtime.storage_usage.service import RemovalRunningError, StorageService

router = APIRouter(prefix="/api/storage", tags=["storage"])


def get_storage_service(request: Request) -> StorageService:
    """One service per app: it keeps the latest report and the removal jobs."""
    service = getattr(request.app.state, "storage_service", None)
    if service is None:
        manager: SessionManager = request.app.state.manager

        async def chat_facts() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
            chats = await manager.store.list_storage_facts()
            workspaces = [
                {
                    "id": row.id,
                    "root": row.workspace_root,
                    "internal": bool(row.workspace_key and row.workspace_key.startswith(INTERNAL_WORKSPACE_KEY_PREFIX)),
                }
                for row in await manager.workspace_store.list(include_internal=True)
            ]
            return chats, workspaces

        service = StorageService.for_settings(manager.settings, chat_facts)
        request.app.state.storage_service = service
    return service


StorageServiceDep = Annotated[StorageService, Depends(get_storage_service)]


class ScanPathRequest(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class RemovalRequest(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=10_000)


@router.get("", response_model=None)
async def storage_report(service: StorageServiceDep, refresh: bool = False) -> dict[str, Any]:
    return await service.report(refresh=refresh)


@router.post("/scan-path", response_model=None)
async def scan_path(body: ScanPathRequest, service: StorageServiceDep) -> dict[str, Any]:
    try:
        return await service.scan_path(body.path)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(404, "Folder not found") from exc


@router.get("/worktrees", response_model=None)
async def storage_worktrees(service: StorageServiceDep, refresh: bool = False) -> dict[str, Any]:
    return await service.worktrees(refresh=refresh)


@router.post("/removals", status_code=202, response_model=None)
async def start_removal(body: RemovalRequest, service: StorageServiceDep) -> dict[str, Any]:
    try:
        return await service.start_removal(body.paths)
    except RemovalRunningError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/removals/{job_id}", response_model=None)
async def removal(job_id: str, service: StorageServiceDep) -> dict[str, Any]:
    snapshot = service.removal(job_id)
    if snapshot is None:
        raise HTTPException(404, "Removal not found")
    return snapshot
