"""Hand-off routes.

Source Runtime:

* ``POST /api/workspaces/{workspace_id}/handoff/project`` — the project's
  hand-off identity.
* ``POST /api/workspaces/{workspace_id}/handoff/files`` — pack the project.
* ``GET /api/workspaces/{workspace_id}/chats/{chat_id}/handoff`` — pack a Chat.
* ``POST /api/workspaces/{workspace_id}/chats/{chat_id}/handoff/complete`` —
  record where the Chat went and archive it.

Target Runtime (it chooses where the project goes):

* ``POST /api/handoff/plan`` — where the project would go, and how.
* ``POST /api/handoff/files`` — unpack a project there.
* ``POST /api/workspaces/{workspace_id}/chats/handoff`` — publish a Chat.

Archives travel as raw ``application/gzip`` bodies so the client can stream
them between Runtimes without holding them in memory.
"""

from __future__ import annotations

from collections.abc import Awaitable
from pathlib import Path
from typing import Annotated

import structlog
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool

from local_runtime.chat.http_router import _summary as chat_summary
from local_runtime.deps import SessionManagerDep, SettingsDep, WorkspaceStoreDep
from local_runtime.git.service import GitError
from local_runtime.handoff.archive import (
    HandoffError,
    archive_response,
    new_archive_path,
    remove_quietly,
    spool_body,
)
from local_runtime.handoff.chat_bundle import complete_handoff, export_chat, import_chat
from local_runtime.handoff.projects import HandoffProjects
from local_runtime.handoff.schemas import (
    ChatHandoffCompleteRequest,
    ChatHandoffCompleteResult,
    ChatHandoffImportResult,
    HandoffFilesExportRequest,
    HandoffFilesMode,
    HandoffFilesResult,
    HandoffPlan,
    HandoffPlanRequest,
    HandoffProjectInfo,
)
from local_runtime.handoff.workspace_files import (
    describe_project,
    pack_workspace,
    plan_destination,
    unpack_workspace,
)

logger = structlog.get_logger(__name__)

router = APIRouter(tags=["handoff"])



def _http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, HandoffError):
        return HTTPException(status_code=exc.status_code, detail=exc.detail)
    message = str(exc) or "Git operation failed"
    return HTTPException(status_code=409, detail={"code": "handoff_git_failed", "message": message})


async def _call[T](operation: Awaitable[T]) -> T:
    try:
        return await operation
    except (HandoffError, GitError) as exc:
        raise _http_error(exc) from exc


async def _spooled(request: Request, data_root: Path, label: str) -> Path:
    path = new_archive_path(data_root, label)
    await _call(spool_body(request.stream(), path))
    return path


async def _workspace_root(store: WorkspaceStoreDep, workspace_id: str) -> str:
    try:
        return (await store.get_required(workspace_id)).workspace_root
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Workspace not found") from exc


@router.post(
    "/api/workspaces/{workspace_id}/handoff/project",
    response_model=HandoffProjectInfo,
    operation_id="describe_handoff_project",
)
async def describe_handoff_project(
    workspace_id: str,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
) -> HandoffProjectInfo:
    root = await _workspace_root(store, workspace_id)
    projects = HandoffProjects(settings.resolved_data_dir)
    return await _call(run_in_threadpool(describe_project, root, projects))


@router.post("/api/handoff/plan", response_model=HandoffPlan, operation_id="plan_handoff_destination")
async def plan_handoff_destination(body: HandoffPlanRequest, settings: SettingsDep) -> HandoffPlan:
    projects = HandoffProjects(settings.resolved_data_dir)
    return await _call(
        run_in_threadpool(
            plan_destination, projects, body.project_id, body.name, body.root_commits
        )
    )


@router.post(
    "/api/workspaces/{workspace_id}/handoff/files",
    response_class=FileResponse,
    operation_id="export_handoff_files",
)
async def export_handoff_files(
    workspace_id: str,
    body: HandoffFilesExportRequest,
    store: WorkspaceStoreDep,
    settings: SettingsDep,
) -> FileResponse:
    root = await _workspace_root(store, workspace_id)
    projects = HandoffProjects(settings.resolved_data_dir)
    output = new_archive_path(settings.resolved_data_dir, "files")
    try:
        manifest = await _call(run_in_threadpool(pack_workspace, root, body, output, projects))
    except BaseException:
        remove_quietly(output)
        raise
    return archive_response(
        output,
        filename="handoff-files.tar.gz",
        headers={"X-Cairnly-Handoff-Files": str(manifest["files"])},
    )


@router.post(
    "/api/handoff/files",
    response_model=HandoffFilesResult,
    operation_id="import_handoff_files",
)
async def import_handoff_files(
    request: Request,
    settings: SettingsDep,
    mode: Annotated[HandoffFilesMode, Query()] = "create",
) -> HandoffFilesResult:
    archive = await _spooled(request, settings.resolved_data_dir, "incoming-files")
    projects = HandoffProjects(settings.resolved_data_dir)
    try:
        result = await _call(run_in_threadpool(unpack_workspace, archive, projects, mode))
    finally:
        remove_quietly(archive)
    logger.info(
        "handoff.files_imported",
        mode=result.mode,
        files=result.files,
        deleted=result.deleted,
        warnings=len(result.warnings),
    )
    return result


@router.get(
    "/api/workspaces/{workspace_id}/chats/{chat_id}/handoff",
    response_class=FileResponse,
    operation_id="export_chat_handoff",
)
async def export_chat_handoff(
    workspace_id: str,
    chat_id: str,
    manager: SessionManagerDep,
) -> FileResponse:
    output = new_archive_path(manager.settings.resolved_data_dir, "chat")
    try:
        manifest = await _call(
            export_chat(manager, workspace_id=workspace_id, chat_id=chat_id, output=output)
        )
    except BaseException:
        remove_quietly(output)
        raise
    return archive_response(
        output,
        filename="chat-handoff.tar.gz",
        headers={"X-Cairnly-Handoff-Revision": manifest["revision"]},
    )


@router.post(
    "/api/workspaces/{workspace_id}/chats/handoff",
    response_model=ChatHandoffImportResult,
    operation_id="import_chat_handoff",
)
async def import_chat_handoff(
    workspace_id: str,
    request: Request,
    manager: SessionManagerDep,
    source_space: Annotated[str | None, Query(max_length=200)] = None,
) -> ChatHandoffImportResult:
    archive = await _spooled(request, manager.settings.resolved_data_dir, "incoming-chat")
    try:
        chat, warnings = await _call(
            import_chat(
                manager,
                workspace_id=workspace_id,
                archive=archive,
                source_space=source_space,
            )
        )
    finally:
        remove_quietly(archive)
    summary = await chat_summary(chat, workspace_id=workspace_id, manager=manager)
    return ChatHandoffImportResult(chat=summary, warnings=warnings)


@router.post(
    "/api/workspaces/{workspace_id}/chats/{chat_id}/handoff/complete",
    response_model=ChatHandoffCompleteResult,
    operation_id="complete_chat_handoff",
)
async def complete_chat_handoff(
    workspace_id: str,
    chat_id: str,
    body: ChatHandoffCompleteRequest,
    manager: SessionManagerDep,
) -> ChatHandoffCompleteResult:
    archived = await _call(
        complete_handoff(
            manager,
            workspace_id=workspace_id,
            chat_id=chat_id,
            target_space=body.target_space,
            target_host=body.target_host,
            target_workspace_root=body.target_workspace_root,
            target_chat_id=body.target_chat_id,
            archive=body.archive,
            expected_revision=body.expected_revision,
        )
    )
    return ChatHandoffCompleteResult(chat_id=chat_id, archived=archived)
