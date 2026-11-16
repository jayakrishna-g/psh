"""Scheduled-task tools for the chat agent.

Lets a conversation manage the scheduler it lives beside: "check my MRs every
weekday at nine" becomes a task without the user leaving the chat for the
form. Every tool goes through :mod:`local_runtime.scheduled_tasks.operations`, the
same path the desktop's form uses, so an agent-made task is indistinguishable
from a hand-made one.

What asks first, and why:

* **create** and **delete** require approval, in every harness mode. A task
  outlives the conversation and runs later with nobody watching, so it is
  standing configuration rather than an action -- the user sees the schedule,
  instructions and permission mode before anything is saved. Delete cannot be
  undone.
* **list**, **pause** and **resume** do not. Listing only reads; pausing and
  resuming are each other's undo and change nothing about what a task does.

Three boundaries hold regardless of what the model asks for:

* Tasks are created in the chat's own workspace. A chat has no business
  scheduling work into a project the user did not open it in.
* A chat may change only the tasks it scheduled itself. The user's standing
  schedules are configuration they built by hand, often in a project they
  share with this chat; a model that misreads "cancel that" should not be
  able to pause the nightly backup, and nobody can ask for a task back once
  it is deleted. Reading stays wide -- the whole workspace is listed, because
  "what do I have scheduled?" is a fair question to ask a chat -- and every
  row says which side of the line it is on.
* A scheduled run's own chat gets no scheduler tools at all (see
  :func:`scheduler_tools_allowed`). A run that could schedule more runs is a
  loop nobody is present to stop.
"""

from __future__ import annotations

from typing import Any, Literal

import structlog
from pydantic_ai import ModelRetry
from pydantic_ai.toolsets import FunctionToolset

from local_runtime.scheduled_tasks import operations
from local_runtime.scheduled_tasks.operations import SchedulerOperationError
from local_runtime.scheduled_tasks.service import SchedulerService
from local_runtime.scheduled_tasks.summary import describe_schedule
from local_runtime.schemas.scheduler import (
    ScheduledTaskCreate,
    ScheduledTaskRow,
)

logger = structlog.get_logger(__name__)

SCHEDULER_TOOL_NAMES: frozenset[str] = frozenset(
    {
        "list_scheduled_tasks",
        "create_scheduled_task",
        "pause_scheduled_task",
        "resume_scheduled_task",
        "delete_scheduled_task",
    }
)

#: The composer's four answers to "who approves?", as the pair each one is
#: on the wire. Auto is "edit" with a review model answering the approvals --
#: the only posture that both acts and finishes with nobody watching, which
#: is why it is what a tool-made task gets unless the user asked otherwise.
Approvals = Literal["auto", "plan", "ask", "bypass"]

#: Where a run works, as the tool takes it. Mirrors the form's three answers.
ChatModes = Literal["new", "same", "branch"]

_POSTURES: dict[str, dict[str, Any]] = {
    "auto": {"permission_mode": "edit", "auto_mode": True},
    "plan": {"permission_mode": "plan"},
    "ask": {"permission_mode": "edit"},
    "bypass": {"permission_mode": "dangerous-edit"},
}

# The running service, installed at boot. Chats are built long after the
# scheduler starts but from code that never sees the FastAPI app, so the
# service is handed over here rather than threaded through every constructor
# between the lifespan and the runtime builder.
_service: SchedulerService | None = None


def install(service: SchedulerService | None) -> None:
    global _service
    _service = service


def installed_service() -> SchedulerService | None:
    return _service


async def scheduler_tools_allowed(chat_id: str) -> bool:
    """Whether a chat may be given the scheduler tools.

    False when the scheduler is not running, and for a chat that is itself a
    scheduled run -- the run rows are what identify those chats.
    """
    service = _service
    if service is None:
        return False
    try:
        return not await service.store.is_run_chat(chat_id)
    except Exception:
        # Unknown is treated as "a run": withholding tools from an ordinary
        # chat costs a feature, handing them to a run could cost a loop.
        logger.warning("scheduler_tools_check_failed", chat_id=chat_id, exc_info=True)
        return False


def _approvals_of(task: ScheduledTaskRow) -> str:
    """The posture a stored task is in, named the way the tool takes it."""
    if task.auto_mode:
        return "auto"
    for name, fields in _POSTURES.items():
        if name != "auto" and fields["permission_mode"] == task.permission_mode:
            return name
    return "inherited from the project"


def _created_in(task: ScheduledTaskRow, chat_id: str) -> bool:
    """Whether ``chat_id`` is the chat this task was scheduled from.

    Every in-chat path stamps ``source_chat_id`` now: this toolset, the chat
    details card's one-click presets, and the card's pick-a-time form, which
    used to seed the modal with the chat id and then drop it on submit -- so a
    task made that way was unmanageable from the very chat it was made in. The
    Scheduled Tasks page has no chat to record, and a duplicate made there
    drops the original's stamp, so those stay nobody's.

    "Scheduled from this chat" therefore includes tasks the *user* made here by
    hand, not only the ones this toolset created. That is deliberate: what the
    boundary protects is the schedules built somewhere else -- the page, or
    another conversation -- which a model misreading "cancel that" must not be
    able to touch. A task made in this chat is part of this conversation
    whoever typed it, and pause and resume are each other's undo; delete still
    asks first.
    """
    return bool(chat_id) and task.source_chat_id == chat_id


def _summary(task: ScheduledTaskRow, *, chat_id: str) -> dict[str, Any]:
    return {
        "id": task.id,
        "title": task.title,
        "status": task.status,
        "schedule": describe_schedule(task),
        "next_run_at": task.next_run_at,
        "last_run_at": task.last_run_at,
        "approvals": _approvals_of(task),
        # Where its runs write. Worth telling the model even though the tool
        # cannot set it: a task that writes to the project folder is a fact
        # the user should hear at creation time, not discover from a dirty
        # working tree. The desktop form is where it is turned on.
        "worktree": bool(task.worktree_enabled),
        "chat_mode": task.chat_mode,
        "last_error": task.last_error,
        # Pause, resume and delete act on these and refuse the rest, so the
        # model can see which ids it may touch before it tries one. "Here"
        # means scheduled from this chat, by the user or by this toolset.
        "created_here": _created_in(task, chat_id),
    }


def build_scheduler_toolset(*, workspace_id: str, chat_id: str) -> FunctionToolset[Any]:
    """Scheduler tools bound to one workspace, for one chat.

    ``chat_id`` is both the author stamped on tasks created here and the limit
    on what they can change: it is what pause, resume and delete check before
    they touch a row.

    The service is looked up per call rather than captured, so a chat built
    while the scheduler was stopping fails the call cleanly instead of acting
    on a dead service.
    """
    tools: FunctionToolset[Any] = FunctionToolset()

    def service() -> SchedulerService:
        current = _service
        if current is None:
            raise ModelRetry("The scheduler is not running, so scheduled tasks are unavailable.")
        return current

    async def visible_task(task_id: str) -> ScheduledTaskRow:
        """The task, provided this chat can see it at all.

        Raises only for the failures another call could fix: an id that does
        not exist, and one in a different workspace, which is reported as
        missing rather than forbidden because from this chat it is not there to
        act on. Whether this chat may *change* it is :func:`not_ours`.
        """
        try:
            task = await operations.load_task(service(), task_id)
        except SchedulerOperationError as exc:
            raise ModelRetry(f"{exc} (id {task_id}). Call list_scheduled_tasks for valid ids.") from exc
        if task.workspace_id != workspace_id:
            raise ModelRetry(
                f"No scheduled task {task_id} in this workspace. "
                "Call list_scheduled_tasks for valid ids."
            )
        return task

    def not_ours(task: ScheduledTaskRow) -> str | None:
        """Why this chat may not change ``task``, or None if it may.

        Returned rather than raised, unlike the refusals above. No corrected
        call would succeed, so ModelRetry would only send the model round again
        -- and on delete, where this runs after the user has already approved,
        a retry re-prompts for the same doomed approval. As a return value the
        model reports it and stops.

        The wording names who can change the task instead of claiming it is
        missing: the model can see it in the list, and the user may have asked
        for it by name.
        """
        if _created_in(task, chat_id):
            return None
        return (
            f"Scheduled task {task.title!r} was not created in this chat, so it "
            "cannot be changed here. Tell the user they can pause, edit or "
            "delete it themselves on the Scheduled Tasks page."
        )

    @tools.tool_plain
    async def list_scheduled_tasks() -> list[dict[str, Any]]:
        """List the scheduled tasks in this workspace.

        Returns each task's id, title, status (active, paused, completed or
        failed), a readable schedule, next and last run times, permission mode
        and last error.

        ``created_here`` is true for the tasks scheduled from this
        conversation, whether the user made them here or you did. Only those
        can be paused, resumed or deleted from here; the rest were built
        elsewhere, and the user changes those on the Scheduled Tasks page.
        Both are listed, so this still answers "what do I have scheduled?".
        """
        tasks = await service().store.list(workspace_id=workspace_id)
        return [_summary(task, chat_id=chat_id) for task in tasks]

    @tools.tool_plain(requires_approval=True)
    async def create_scheduled_task(
        title: str,
        instructions: str,
        schedule_type: Literal["cron", "interval", "one_time", "manual"],
        cron_expression: str | None = None,
        interval_minutes: int | None = None,
        run_at: str | None = None,
        timezone: str | None = None,
        approvals: Approvals = "auto",
        chat_mode: ChatModes = "new",
        notify: bool = True,
    ) -> dict[str, Any]:
        """Create a task that runs on a schedule in this workspace.

        Each run works in a chat in this workspace, with ``instructions`` as its
        first message. With the default ``chat_mode`` that is a new chat per
        run, so write the instructions as a complete, self-contained request:
        the run will not see this conversation. The user is shown the task and
        must approve it before it is saved.

        The task is recorded as this conversation's, which is what later lets
        the pause, resume and delete tools act on it.

        Use this only when the user asks for something to happen later or
        repeatedly ("every morning", "each Friday", "tomorrow at 3pm"). Do not
        schedule work the user wants done now.

        Args:
            title: Short name shown in the task list, e.g. "Morning MR summary".
            instructions: What each run should do, written for a fresh chat.
            schedule_type: "cron" for calendar schedules, "interval" for every N
                minutes, "one_time" for a single future run, "manual" for a
                task that only runs when triggered by hand.
            cron_expression: Five-field cron, required for "cron". Minute hour
                day-of-month month day-of-week, e.g. "0 9 * * 1-5" for weekdays
                at 09:00.
            interval_minutes: Required for "interval"; at least 1.
            run_at: Required for "one_time"; ISO 8601 local date-time, e.g.
                "2026-09-22T15:00:00".
            timezone: IANA zone the schedule is read in, e.g. "Asia/Shanghai".
                Omit to use the user's own timezone.
            approvals: Who approves each action the run wants to take, with
                nobody watching. "auto" (default) has a review model approve
                them, which is the only answer that both acts and finishes
                unattended — use it for work that edits or runs commands.
                "plan" reads and analyses only; prefer it when the task is
                purely a report. "ask" pauses for every edit or command, so an
                unattended run waits an hour for the user and then declines;
                it is rarely the right answer for a schedule. "bypass" acts
                with no approval at all — only when the user asks for that.
            chat_mode: Where each run works. "new" (default) starts a fresh
                chat per run, so the instructions must stand alone. "same"
                continues one chat, so each run sees what earlier runs did —
                use it when the user asks a task to keep working on one thing.
                "branch" copies the previous run's chat, so a run reads that
                history without changing it.
            notify: Show a desktop notification when each run finishes. False
                keeps results in the run's chat only.
        """
        fields: dict[str, Any] = {}
        if schedule_type == "cron":
            if not cron_expression:
                raise ModelRetry('schedule_type "cron" needs cron_expression, e.g. "0 9 * * 1-5".')
            fields["cron_expression"] = cron_expression.strip()
        elif schedule_type == "interval":
            if not interval_minutes or interval_minutes < 1:
                raise ModelRetry('schedule_type "interval" needs interval_minutes of at least 1.')
            fields["interval_seconds"] = interval_minutes * 60
        elif schedule_type == "one_time":
            if not run_at:
                raise ModelRetry('schedule_type "one_time" needs run_at, e.g. "2026-09-22T15:00:00".')
            fields["execute_at"] = run_at
        body = ScheduledTaskCreate(
            workspace_id=workspace_id,
            title=title.strip() or "Scheduled task",
            prompt=instructions,
            schedule_type=schedule_type,
            timezone=timezone,
            **_POSTURES[approvals],
            delivery="notify" if notify else "silent",
            chat_mode=chat_mode,
            source_chat_id=chat_id,
            **fields,
        )
        try:
            task = await operations.create_task(service(), body)
        except SchedulerOperationError as exc:
            # A bad cron or date is the model's to fix; say what was wrong.
            raise ModelRetry(f"Could not create the task: {exc}") from exc
        return _summary(task, chat_id=chat_id)

    @tools.tool_plain
    async def pause_scheduled_task(task_id: str) -> dict[str, Any] | str:
        """Pause a scheduled task so it stops running until resumed.

        Only a task this conversation scheduled (``created_here``) can be
        paused from here; for any other the answer is the refusal to pass on.
        """
        refusal = not_ours(await visible_task(task_id))
        if refusal is not None:
            return refusal
        return _summary(
            await operations.pause_task(service(), task_id), chat_id=chat_id
        )

    @tools.tool_plain
    async def resume_scheduled_task(task_id: str) -> dict[str, Any] | str:
        """Resume a paused or failed scheduled task.

        Only a task this conversation scheduled (``created_here``) can be
        resumed from here; for any other the answer is the refusal to pass on.
        """
        refusal = not_ours(await visible_task(task_id))
        if refusal is not None:
            return refusal
        try:
            task = await operations.resume_task(service(), task_id)
        except SchedulerOperationError as exc:
            raise ModelRetry(f"Could not resume the task: {exc}") from exc
        return _summary(task, chat_id=chat_id)

    @tools.tool_plain(requires_approval=True)
    async def delete_scheduled_task(task_id: str) -> str:
        """Delete a scheduled task permanently. The chats its past runs created
        are kept. To stop a task temporarily, pause it instead.

        Only a task this conversation scheduled (``created_here``) can be
        deleted from here; for any other the answer is the refusal to pass on,
        and nothing is deleted.
        """
        task = await visible_task(task_id)
        refusal = not_ours(task)
        if refusal is not None:
            return refusal
        await operations.delete_task(service(), task_id)
        return f"Deleted scheduled task {task.title!r}."

    return tools
