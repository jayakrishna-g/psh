"""Typed publisher for scheduler-domain facts."""

from __future__ import annotations

from typing import Any, Literal

from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.scheduled_tasks.summary import describe_schedule
from local_runtime.schemas.scheduler_events import (
    SchedulerRunCompleted,
    SchedulerRunInputRequired,
    SchedulerRunStarted,
    SchedulerTaskCancelled,
    SchedulerTaskScheduled,
)


def _facts(task: Any, workspace_label: str | None) -> dict[str, Any]:
    """Identity + configuration every scheduler notification shows."""
    next_run_at = getattr(task, "next_run_at", None)
    return {
        "scope_key": task.workspace_id,
        "workspace_id": task.workspace_id,
        "task_id": task.id,
        "task_title": task.title,
        "delivery": task.delivery,
        "notify_desktop": bool(getattr(task, "notify_desktop", True)),
        "schedule_summary": describe_schedule(task),
        # The label the client stored on the task is the name the user knows;
        # a path-derived one is the fallback, the id the last resort.
        "workspace_label": (
            getattr(task, "workspace_label", None) or workspace_label or task.workspace_id
        ),
        "model": getattr(task, "llm_id", None),
        "next_run_at": str(next_run_at) if next_run_at else None,
        "timezone": getattr(task, "timezone", None),
    }


class SchedulerPublisher(DomainPublisher):
    """Emits scheduler-domain facts (scope = workspace_id)."""

    def task_scheduled(
        self,
        task: Any,
        *,
        reason: Literal["created", "updated", "resumed"] = "created",
        workspace_label: str | None = None,
    ) -> SchedulerTaskScheduled:
        return self._emit(
            SchedulerTaskScheduled(**_facts(task, workspace_label), reason=reason)
        )

    def run_started(
        self,
        task: Any,
        *,
        run_id: str,
        chat_id: str | None,
        workspace_label: str | None = None,
    ) -> SchedulerRunStarted:
        return self._emit(
            SchedulerRunStarted(**_facts(task, workspace_label), run_id=run_id, chat_id=chat_id)
        )

    def run_completed(
        self,
        task: Any,
        *,
        chat_id: str | None,
        outcome: Literal["success", "error", "interrupted", "cancelled"],
        error: str | None,
        task_status: str,
        started_at: str | None = None,
        duration_seconds: float | None = None,
        auto_paused: bool = False,
        workspace_label: str | None = None,
    ) -> SchedulerRunCompleted:
        return self._emit(
            SchedulerRunCompleted(
                **_facts(task, workspace_label),
                chat_id=chat_id,
                outcome=outcome,
                error=error,
                task_status=task_status,
                started_at=started_at,
                duration_seconds=duration_seconds,
                auto_paused=auto_paused,
            )
        )

    def run_input_required(
        self,
        task: Any,
        *,
        chat_id: str,
        workspace_label: str | None = None,
    ) -> SchedulerRunInputRequired:
        return self._emit(
            SchedulerRunInputRequired(**_facts(task, workspace_label), chat_id=chat_id)
        )

    def task_cancelled(
        self,
        task: Any,
        *,
        reason: Literal["deleted", "paused"],
        error: str | None = None,
        workspace_label: str | None = None,
    ) -> SchedulerTaskCancelled:
        return self._emit(
            SchedulerTaskCancelled(**_facts(task, workspace_label), reason=reason, error=error)
        )
