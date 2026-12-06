"""Scheduler-domain event facts (control plane).

Published by the SchedulerService and the scheduler HTTP router as a task
moves through its lifecycle; consumed by the scheduler saga, which renders a
"Cairnly Scheduler" notification and forwards to Socket.IO so the desktop can raise a
native notification deep-linking to the run's chat. Scope key is the
``workspace_id``.

Every fact carries the task's identity *and* its current configuration
(schedule, model, next run) so a notification can describe the task without
the subscriber going back to the store.
"""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.events import RuntimeEvent

SCHEDULER_DOMAIN = "scheduler"


class SchedulerEvent(RuntimeEvent):
    """Base for scheduler-domain facts (``scope_key`` is the workspace id)."""

    domain: Literal["scheduler"] = SCHEDULER_DOMAIN
    workspace_id: str


class SchedulerTaskFact(SchedulerEvent):
    """Task identity and configuration shown on every notification.

    ``delivery`` travels with the fact so subscribers can honor the task's
    notify/silent preference without a store lookup.
    """

    task_id: str
    task_title: str
    #: Gates the hosted notification.
    delivery: Literal["notify", "silent"]
    #: Gates the native desktop notification, chosen independently.
    notify_desktop: bool = True
    #: Human summary of the schedule, e.g. "Weekdays at 09:00".
    schedule_summary: str = ""
    #: Workspace label when resolvable, else the id.
    workspace_label: str | None = None
    #: Model the run uses, when the task pins one.
    model: str | None = None
    next_run_at: str | None = None
    #: The task's IANA zone. Timestamps on a card are read by a person, so
    #: they are rendered in this zone rather than whatever zone each value
    #: happened to be stored in — run times are recorded in UTC while trigger
    #: times come back from APScheduler already localised.
    timezone: str | None = None


class SchedulerTaskScheduled(SchedulerTaskFact):
    """A task became active — newly created, edited, or resumed."""

    type: Literal["scheduler.task_scheduled"] = "scheduler.task_scheduled"
    reason: Literal["created", "updated", "resumed"] = "created"


class SchedulerRunStarted(SchedulerTaskFact):
    """A run began. Emitted for scheduled and manually triggered runs alike."""

    type: Literal["scheduler.run_started"] = "scheduler.run_started"
    run_id: str
    chat_id: str | None = None


class SchedulerRunCompleted(SchedulerTaskFact):
    """A scheduled task run finished (success or error)."""

    type: Literal["scheduler.run_completed"] = "scheduler.run_completed"
    chat_id: str | None
    outcome: Literal["success", "error", "interrupted", "cancelled"]
    error: str | None = None
    task_status: str
    started_at: str | None = None
    duration_seconds: float | None = None
    #: True when this failure crossed the consecutive-failure threshold and
    #: the task was paused automatically.
    auto_paused: bool = False


class SchedulerRunInputRequired(SchedulerTaskFact):
    """A run's agent turn is suspended waiting for user input (approval or
    question). The run cannot finish until the user answers in the chat."""

    type: Literal["scheduler.run_input_required"] = "scheduler.run_input_required"
    chat_id: str


class SchedulerTaskCancelled(SchedulerTaskFact):
    """A task stopped running because the user deleted or paused it.

    Auto-pause after repeated failures is *not* reported here — it always
    accompanies a failed run, and ``SchedulerRunCompleted.auto_paused`` says
    so on that run's notification. Emitting both would notify twice for one
    event.
    """

    type: Literal["scheduler.task_cancelled"] = "scheduler.task_cancelled"
    reason: Literal["deleted", "paused"]
    error: str | None = None
