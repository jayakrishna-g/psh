from __future__ import annotations

from collections.abc import Awaitable
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.deps import SessionManagerDep
from local_runtime.manager.service import ManagerSettings

router = APIRouter(prefix="/api/manager", tags=["manager-thread"])


class FeatureUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool


class OpenManager(BaseModel):
    model_config = ConfigDict(extra="forbid")
    llm_id: str = Field(min_length=1, max_length=300)
    worker_mode: Literal["auto", "plan", "edit"] | None = None


class PublicSettings(BaseModel):
    enabled: bool
    llm_id: str | None
    last_checked_at: str | None


async def _call[T](operation: Awaitable[T]) -> T:
    try:
        return await operation
    except PermissionError as error:
        raise HTTPException(status_code=403, detail=str(error)) from error
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Manager item was not found") from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except (ActiveWorkspaceAgentsError, TimeoutError) as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.get("/settings", response_model=PublicSettings)
async def settings(manager: SessionManagerDep) -> ManagerSettings:
    user_id, _ = await manager.auth.effective_identity()
    return await manager.manager_thread.settings(user_id)


@router.put("/settings", response_model=PublicSettings)
async def configure(body: FeatureUpdate, manager: SessionManagerDep) -> ManagerSettings:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.configure(user_id, enabled=body.enabled))


@router.post("/session")
async def open_manager(body: OpenManager, manager: SessionManagerDep) -> dict[str, str]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.ensure_session(user_id, llm_id=body.llm_id, worker_mode=body.worker_mode))


@router.get("/overview")
async def overview(
    manager: SessionManagerDep, limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0),
    query: str = Query("", max_length=300), activity: Literal["all", "attention", "working", "other"] = "all",
    workspace_offset: int = Query(0, ge=0),
) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.overview(user_id, limit=limit, offset=offset, query=query,
                                                      activity=activity, workspace_offset=workspace_offset))


@router.get("/search")
async def search(manager: SessionManagerDep, q: str = Query(min_length=1, max_length=300), limit: int = Query(10, ge=1, le=20)) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.search_chats(user_id, q, limit=limit))


@router.get("/worker-status")
async def worker_status(manager: SessionManagerDep, chat_id: list[str] = Query(min_length=1, max_length=50)) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.worker_status(user_id, chat_id))


@router.get("/actions")
async def actions(manager: SessionManagerDep, limit: int = Query(20, ge=1, le=100), offset: int = Query(0, ge=0)) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.list_actions(user_id, limit=limit, offset=offset))


@router.post("/check")
async def check(manager: SessionManagerDep) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.check_now(user_id))


@router.get("/navigation")
async def navigation(manager: SessionManagerDep) -> list[dict[str, Any]]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.navigation_changes(user_id))


@router.get("/archives")
async def archives(manager: SessionManagerDep, query: str = Query("", max_length=300),
                   limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0), chat_offset: int = Query(0, ge=0)) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.archives(user_id, query=query, limit=limit, offset=offset, chat_offset=chat_offset))


@router.get("/worktrees")
async def worktrees(manager: SessionManagerDep, source_workspace_id: str,
                    status: Literal["all", "active", "archived"] = "all",
                    limit: int = Query(50, ge=1, le=50), offset: int = Query(0, ge=0)) -> dict[str, Any]:
    user_id, _ = await manager.auth.effective_identity()
    return await _call(manager.manager_thread.list_worktrees(user_id, source_workspace_id, status=status, limit=limit, offset=offset))
