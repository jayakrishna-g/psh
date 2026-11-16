"""Scheduler domain event router (saga).

Turns scheduler facts into Socket.IO broadcasts, which the desktop turns into
native notifications deep-linking to the run's chat.
"""

from __future__ import annotations

from typing import Annotated, Any

from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.ports import SocketEmitter
from local_runtime.event_bus.providers import get_socket_emitter
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.scheduler_events import (
    SCHEDULER_DOMAIN,
    SchedulerRunCompleted,
    SchedulerRunInputRequired,
    SchedulerRunStarted,
    SchedulerTaskCancelled,
    SchedulerTaskScheduled,
)

scheduler_events = EventRouter(domain=SCHEDULER_DOMAIN)


@scheduler_events.on(SchedulerTaskScheduled)
async def on_task_scheduled(
    event: SchedulerTaskScheduled,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "scheduler_task_event",
        {**_wire(event), "kind": "scheduled", "reason": event.reason},
    )


@scheduler_events.on(SchedulerRunStarted)
async def on_run_started(
    event: SchedulerRunStarted,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "scheduler_task_event",
        {**_wire(event), "kind": "started", "chat_id": event.chat_id, "run_id": event.run_id},
    )


@scheduler_events.on(SchedulerRunCompleted)
async def on_run_completed(
    event: SchedulerRunCompleted,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "scheduler_run_completed",
        {
            # Keys the desktop already consumes stay exactly as they were.
            "workspace_id": event.workspace_id,
            "task_id": event.task_id,
            "task_title": event.task_title,
            "chat_id": event.chat_id,
            "outcome": event.outcome,
            "error": event.error,
            "delivery": event.delivery,
            "notify_desktop": event.notify_desktop,
            "task_status": event.task_status,
            # Added detail for a richer notification.
            "schedule_summary": event.schedule_summary,
            "workspace_label": event.workspace_label,
            "next_run_at": event.next_run_at,
            "duration_seconds": event.duration_seconds,
            "auto_paused": event.auto_paused,
        },
    )


@scheduler_events.on(SchedulerRunInputRequired)
async def on_run_input_required(
    event: SchedulerRunInputRequired,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "scheduler_run_input_required",
        {
            "workspace_id": event.workspace_id,
            "task_id": event.task_id,
            "task_title": event.task_title,
            "chat_id": event.chat_id,
            "delivery": event.delivery,
            "notify_desktop": event.notify_desktop,
            "schedule_summary": event.schedule_summary,
            "workspace_label": event.workspace_label,
        },
    )


@scheduler_events.on(SchedulerTaskCancelled)
async def on_task_cancelled(
    event: SchedulerTaskCancelled,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "scheduler_task_event",
        {**_wire(event), "kind": "cancelled", "reason": event.reason, "error": event.error},
    )


def _wire(event: Any) -> dict[str, Any]:
    """Common payload for the generic task-event channel.

    Scheduled/started/cancelled all render the same way on the desktop, so
    they share one socket event with a ``kind`` discriminator rather than
    three near-identical channels.
    """
    return {
        "workspace_id": event.workspace_id,
        "task_id": event.task_id,
        "task_title": event.task_title,
        "delivery": event.delivery,
        "notify_desktop": event.notify_desktop,
        "schedule_summary": event.schedule_summary,
        "workspace_label": event.workspace_label,
        "model": event.model,
        "next_run_at": event.next_run_at,
    }
