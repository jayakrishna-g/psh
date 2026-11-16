"""Personal and workspace memory API routes."""

from __future__ import annotations

from fastapi import APIRouter
from local_runtime.deps import SettingsDep, WorkspaceStoreDep
from local_runtime.harness.capabilities.memory.service import (
    list_memory_files,
    memory_store_for_global,
    memory_store_for_workspace,
    read_memory_file,
)
from local_runtime.schemas.memory import (
    WorkspaceMemoryFileResponse,
    WorkspaceMemoryIndexResponse,
)

router = APIRouter(tags=["memory"])


@router.get(
    "/api/memory",
    response_model=WorkspaceMemoryIndexResponse,
    operation_id="list_global_memory",
)
async def list_global_memory(settings: SettingsDep) -> WorkspaceMemoryIndexResponse:
    return list_memory_files(memory_store_for_global(settings=settings))


@router.get(
    "/api/memory/{path:path}",
    response_model=WorkspaceMemoryFileResponse,
    operation_id="get_global_memory_file",
)
async def get_global_memory_file(
    path: str,
    settings: SettingsDep,
) -> WorkspaceMemoryFileResponse:
    return read_memory_file(memory_store_for_global(settings=settings), path)


@router.get(
    "/api/workspaces/{workspace_id}/memory",
    response_model=WorkspaceMemoryIndexResponse,
    operation_id="list_workspace_memory",
)
async def list_workspace_memory(
    workspace_id: str,
    settings: SettingsDep,
    workspace_store: WorkspaceStoreDep,
) -> WorkspaceMemoryIndexResponse:
    store = await memory_store_for_workspace(
        settings=settings,
        workspace_store=workspace_store,
        workspace_id=workspace_id,
    )
    return list_memory_files(store)


@router.get(
    "/api/workspaces/{workspace_id}/memory/{path:path}",
    response_model=WorkspaceMemoryFileResponse,
    operation_id="get_workspace_memory_file",
)
async def get_workspace_memory_file(
    workspace_id: str,
    path: str,
    settings: SettingsDep,
    workspace_store: WorkspaceStoreDep,
) -> WorkspaceMemoryFileResponse:
    store = await memory_store_for_workspace(
        settings=settings,
        workspace_store=workspace_store,
        workspace_id=workspace_id,
    )
    return read_memory_file(store, path)
