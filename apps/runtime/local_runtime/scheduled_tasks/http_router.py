"""HTTP API for scheduled tasks — the contract the desktop UI (MR !504) calls.

Mounted at ``/api/scheduler`` with the standard auth dependency. Response
shapes must stay field-compatible with the UI's ``types.ts``.
"""

from __future__ import annotations

from typing import Annotated, Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request, Response

from local_runtime.scheduled_tasks import operations
from local_runtime.scheduled_tasks.operations import SchedulerOperationError
from local_runtime.scheduled_tasks.service import (
    SchedulerService,
    ScheduleValidationError,
)
from local_runtime.schemas.scheduler import (
    ScheduledTaskCreate,
    ScheduledTaskPreview,
    ScheduledTaskRow,
    ScheduledTaskRunRow,
    ScheduledTaskUpdate,
)

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/scheduler", tags=["scheduler"])


def get_scheduler_service(request: Request) -> SchedulerService:
    service = getattr(request.app.state, "scheduler", None)
    if service is None:
        raise HTTPException(status_code=503, detail={"code": "not_ready", "message": "Scheduler not started"})
    return service


SchedulerDep = Annotated[SchedulerService, Depends(get_scheduler_service)]


def _http_error(exc: SchedulerOperationError) -> HTTPException:
    return HTTPException(
        status_code=exc.status_code,
        detail={"code": exc.code, "message": str(exc)},
    )


def _not_found() -> HTTPException:
    return _http_error(operations.TaskNotFound())


async def _load_task(service: SchedulerService, task_id: str) -> ScheduledTaskRow:
    try:
        return await operations.load_task(service, task_id)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from None


async def _say_why_blocked(service: SchedulerService, tasks: list[ScheduledTaskRow]) -> None:
    """Annotate each task with why its workspace cannot run it, if it cannot.

    Resolved once per workspace rather than once per task: a list is usually
    several tasks over a handful of projects, and the check touches the store
    and the filesystem.
    """
    seen: dict[str, str | None] = {}
    for task in tasks:
        if task.workspace_id not in seen:
            seen[task.workspace_id] = await service.workspace_unavailable_reason(
                task.workspace_id
            )
        task.workspace_unavailable_reason = seen[task.workspace_id]


@router.get("/tasks", response_model=list[ScheduledTaskRow], operation_id="list_scheduled_tasks")
async def list_tasks(
    service: SchedulerDep, workspace_id: str | None = None
) -> list[ScheduledTaskRow]:
    tasks = await service.store.list(workspace_id=workspace_id)
    # One query for the whole list: a run suspended on a question is invisible
    # on the task row, which still reads "Active".
    waiting = await service.store.tasks_awaiting_input()
    for task in tasks:
        task.awaiting_input = task.id in waiting
    await _say_why_blocked(service, tasks)
    return tasks


@router.post("/tasks", response_model=ScheduledTaskRow, operation_id="create_scheduled_task")
async def create_task(service: SchedulerDep, body: ScheduledTaskCreate) -> ScheduledTaskRow:
    try:
        return await operations.create_task(service, body)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from exc


@router.post("/preview", operation_id="preview_scheduled_task_runs")
async def preview_runs(service: SchedulerDep, body: ScheduledTaskPreview) -> dict[str, Any]:
    """Next fire times for a schedule that has not been saved yet.

    The form uses this to show what a schedule actually means before the user
    commits to it — computed from the same trigger the scheduler registers, so
    the preview cannot disagree with reality.
    """
    probe = ScheduledTaskRow(
        id="preview",
        workspace_id="preview",
        title="preview",
        prompt="preview",
        **body.model_dump(),
    )
    try:
        return {"upcoming": service.upcoming_runs(probe, count=5)}
    except ScheduleValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_schedule", "message": str(exc)},
        ) from exc


@router.get("/tasks/{task_id}", response_model=ScheduledTaskRow, operation_id="get_scheduled_task")
async def get_task(service: SchedulerDep, task_id: str) -> ScheduledTaskRow:
    task = await _load_task(service, task_id)
    task.awaiting_input = task.id in await service.store.tasks_awaiting_input()
    await _say_why_blocked(service, [task])
    return task


@router.patch("/tasks/{task_id}", response_model=ScheduledTaskRow, operation_id="update_scheduled_task")
async def update_task(
    service: SchedulerDep, task_id: str, body: ScheduledTaskUpdate
) -> ScheduledTaskRow:
    try:
        return await operations.update_task(service, task_id, body)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from exc


@router.delete("/tasks/{task_id}", status_code=204, operation_id="delete_scheduled_task")
async def delete_task(
    service: SchedulerDep, task_id: str, delete_chats: bool = False
) -> Response:
    try:
        await operations.delete_task(service, task_id, delete_chats=delete_chats)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from exc
    return Response(status_code=204)


@router.post("/tasks/{task_id}/pause", response_model=ScheduledTaskRow, operation_id="pause_scheduled_task")
async def pause_task(service: SchedulerDep, task_id: str) -> ScheduledTaskRow:
    try:
        return await operations.pause_task(service, task_id)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from exc


@router.post("/tasks/{task_id}/resume", response_model=ScheduledTaskRow, operation_id="resume_scheduled_task")
async def resume_task(service: SchedulerDep, task_id: str) -> ScheduledTaskRow:
    try:
        return await operations.resume_task(service, task_id)
    except SchedulerOperationError as exc:
        raise _http_error(exc) from exc


@router.post("/tasks/{task_id}/run", status_code=202, operation_id="run_scheduled_task")
async def run_task(service: SchedulerDep, task_id: str) -> dict[str, str]:
    await _load_task(service, task_id)
    service.run_now(task_id)
    return {"status": "started"}


@router.get(
    "/runs",
    response_model=list[ScheduledTaskRunRow],
    operation_id="list_workspace_scheduled_runs",
)
async def list_workspace_runs(
    service: SchedulerDep, workspace_id: str
) -> list[ScheduledTaskRunRow]:
    """Recent runs for every task in one workspace, newest first."""
    return await service.store.list_runs_for_workspace(workspace_id)


@router.get(
    "/tasks/{task_id}/runs",
    response_model=list[ScheduledTaskRunRow],
    operation_id="list_scheduled_task_runs",
)
async def list_runs(service: SchedulerDep, task_id: str) -> list[ScheduledTaskRunRow]:
    await _load_task(service, task_id)
    return await service.store.list_runs(task_id)
