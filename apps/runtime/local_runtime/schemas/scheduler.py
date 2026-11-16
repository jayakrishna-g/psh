"""Scheduler API schemas.

Field names and value enums mirror the desktop UI contract
(``apps/desktop/src/renderer/src/features/scheduled-tasks/types.ts``);
changing them is a breaking API change for MR !504's UI.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

# ``manual`` has no trigger at all: the task exists and stays active, but only
# runs when the user triggers it (or an agent calls the run tool).
PermissionMode = Literal["edit", "plan", "dangerous-edit"]
ScheduleType = Literal["interval", "cron", "one_time", "manual"]
#: Where a run works. ``new`` opens a chat per run (what every task did before
#: the choice existed), ``same`` keeps appending to one chat the task owns so
#: runs build on each other, and ``branch`` forks the previous run's chat so a
#: run sees that history without being able to rewrite it.
ChatMode = Literal["new", "same", "branch"]
# ``failed`` means auto-paused after repeated consecutive failures.
TaskStatus = Literal["active", "paused", "completed", "failed"]
DeliveryMode = Literal["notify", "silent"]
#: ``interrupted`` is a run that started and was cut short by the host
#: suspending, not by anything the task did — it is reported, but deliberately
#: does not count toward the consecutive-failure budget that auto-pauses a task.
RunOutcome = Literal[
    "running", "success", "error", "skipped_missed", "cancelled", "interrupted"
]


class ScheduledTaskRow(BaseModel):
    """Pydantic view of a ``scheduled_task`` table row."""

    id: str
    workspace_id: str
    title: str
    prompt: str
    schedule_type: ScheduleType
    interval_seconds: int | None = None
    cron_expression: str | None = None
    execute_at: str | None = None
    timezone: str | None = None
    llm_id: str | None = None
    #: Harness mode for the run's chat; null inherits the workspace's last.
    permission_mode: PermissionMode | None = None
    #: With ``permission_mode`` "edit", a review model approves each action
    #: instead of a person — the one posture that both acts and finishes with
    #: nobody watching. Mirrors the composer pair (mode + auto_mode).
    auto_mode: bool = False
    workspace_label: str | None = None
    delivery: DeliveryMode = "notify"
    notify_desktop: bool = True
    #: Give this task's runs a checkout of their own. One worktree per task,
    #: made on the first run that needs it and reused after, so a run never
    #: edits the workspace folder a person is working in.
    worktree_enabled: bool = False
    #: Branch a run's worktree checks out; null names one after the task.
    worktree_branch: str | None = None
    #: What that branch is created from — branch, tag or commit; null is HEAD.
    worktree_base_ref: str | None = None
    #: The workspace row this task's checkout registered, once one exists — so
    #: a client can open the checkout the runs happen in. Null until the first
    #: run makes the worktree, and cleared if Storage removes it.
    worktree_workspace_id: str | None = None
    status: TaskStatus = "active"
    execution_count: int = 0
    last_run_at: str | None = None
    last_chat_id: str | None = None
    #: The chat this task was scheduled from, when it was scheduled from one.
    source_chat_id: str | None = None
    #: Where a run works: a fresh chat, this task's own chat, or a branch of
    #: the previous run's. See :data:`ChatMode`.
    chat_mode: ChatMode = "new"
    next_run_at: str | None = None
    consecutive_failures: int = 0
    last_error: str | None = None
    last_error_at: str | None = None
    #: Derived, not stored: this task's in-flight run is suspended on an
    #: approval or a question. The list otherwise shows it as plain "Active",
    #: giving no sign that a run is sitting there waiting for an answer.
    awaiting_input: bool = False
    #: Derived, not stored: why this task's workspace cannot run it, or null
    #: when it can. The runtime is the only side that can answer this -- it
    #: owns the workspace rows and it is what refuses the run -- so it says
    #: so here rather than leaving each client to guess from whatever list
    #: of projects it happens to hold.
    workspace_unavailable_reason: str | None = None
    created_at: str | None = None
    updated_at: str | None = None


class ScheduledTaskRunRow(BaseModel):
    """Pydantic view of a ``scheduled_task_run`` table row."""

    id: str
    task_id: str
    chat_id: str | None = None
    #: The workspace the run's chat lives in, read from the chat rather than
    #: stored: a run of a worktree task makes its chat in the checkout, not in
    #: the task's project, and the client needs that id to open it. Null when
    #: there is no chat, or on the paths that do not look it up -- the client
    #: then falls back to the task's own workspace, which is where the chat of
    #: any run made before the task had a checkout actually is.
    chat_workspace_id: str | None = None
    #: That workspace's folder, read alongside it. The Desktop needs the path,
    #: not just the id: a checkout the Runtime made on its own is not one of
    #: the Desktop's projects, and the Desktop registers a project by folder.
    #: Without it the id names a workspace the client cannot open.
    chat_workspace_root: str | None = None
    started_at: str
    finished_at: str | None = None
    outcome: RunOutcome = "running"
    error: str | None = None
    detail: list[dict[str, Any]] | None = None


class ScheduledTaskCreate(BaseModel):
    workspace_id: str
    title: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    schedule_type: ScheduleType
    interval_seconds: int | None = Field(default=None, ge=60)
    cron_expression: str | None = None
    execute_at: str | None = None
    timezone: str | None = None
    llm_id: str | None = None
    #: Harness mode for the run's chat; null inherits the workspace's last.
    permission_mode: PermissionMode | None = None
    #: With ``permission_mode`` "edit", a review model approves each action
    #: instead of a person — the one posture that both acts and finishes with
    #: nobody watching. Mirrors the composer pair (mode + auto_mode).
    auto_mode: bool = False
    #: The label the client shows for this workspace, for notifications.
    workspace_label: str | None = None
    delivery: DeliveryMode = "notify"
    notify_desktop: bool = True
    #: Give this task's runs a checkout of their own. One worktree per task,
    #: made on the first run that needs it and reused after, so a run never
    #: edits the workspace folder a person is working in.
    worktree_enabled: bool = False
    #: Branch the worktree checks out; null names one after the task.
    worktree_branch: str | None = Field(default=None, max_length=255)
    #: What that branch is created from — branch, tag or commit; null is HEAD.
    worktree_base_ref: str | None = Field(default=None, max_length=255)
    #: The chat this was scheduled from, so that chat can say so later.
    source_chat_id: str | None = None
    #: Where each run works: a fresh chat (default), this task's own chat, or a
    #: branch of the previous run's chat.
    chat_mode: ChatMode = "new"


class ScheduledTaskPreview(BaseModel):
    """Just the schedule half of a task, for previewing upcoming fire times."""

    schedule_type: ScheduleType
    interval_seconds: int | None = Field(default=None, ge=60)
    cron_expression: str | None = None
    execute_at: str | None = None
    timezone: str | None = None


class ScheduledTaskUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1)
    prompt: str | None = Field(default=None, min_length=1)
    schedule_type: ScheduleType | None = None
    interval_seconds: int | None = Field(default=None, ge=60)
    cron_expression: str | None = None
    execute_at: str | None = None
    timezone: str | None = None
    llm_id: str | None = None
    #: Harness mode for the run's chat; null inherits the workspace's last.
    permission_mode: PermissionMode | None = None
    #: With ``permission_mode`` "edit", a review model approves each action
    #: instead of a person — the one posture that both acts and finishes with
    #: nobody watching. Mirrors the composer pair (mode + auto_mode).
    auto_mode: bool | None = None
    workspace_label: str | None = None
    delivery: DeliveryMode | None = None
    notify_desktop: bool | None = None
    #: Turn the task's own checkout on or off. Turning it off leaves the
    #: worktree on disk (Settings → Storage removes it) and only sends future
    #: runs back to the workspace folder.
    worktree_enabled: bool | None = None
    #: Branch the worktree checks out; null names one after the task. Applies
    #: to the next worktree made — an existing one is not moved.
    worktree_branch: str | None = Field(default=None, max_length=255)
    #: What that branch is created from; null is HEAD.
    worktree_base_ref: str | None = Field(default=None, max_length=255)
    #: Where each run works. Changing this changes where the *next* run goes;
    #: chats earlier runs already made are left alone.
    chat_mode: ChatMode | None = None
