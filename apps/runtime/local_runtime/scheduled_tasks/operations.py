"""Task lifecycle operations shared by the HTTP API and the agent tools.

Creating, pausing, resuming and deleting a task each touch three things that
must stay in step: the stored row, the trigger registered with the scheduler,
and the lifecycle notification. The desktop reaches them through
``http_router`` and a chat reaches them through ``agent_tools``; both call
these functions so the two cannot drift -- a task an agent creates is exactly
the task the form would have created.

Failures are raised as :class:`SchedulerOperationError` subclasses carrying a
stable ``code``. The router turns them into HTTP errors; the tools turn them
into a message the model can act on.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Literal

import structlog

from local_runtime.scheduled_tasks.service import SchedulerService, ScheduleValidationError
from local_runtime.schemas.scheduler import (
    ScheduledTaskCreate,
    ScheduledTaskRow,
    ScheduledTaskUpdate,
)

logger = structlog.get_logger(__name__)


class SchedulerOperationError(Exception):
    """A task operation the caller asked for cannot be carried out."""

    code = "scheduler_error"
    status_code = 422


class TaskNotFound(SchedulerOperationError):
    code = "task_not_found"
    status_code = 404

    def __init__(self) -> None:
        super().__init__("Scheduled task not found")


class UnknownWorkspace(SchedulerOperationError):
    code = "unknown_workspace"

    def __init__(self, workspace_id: str) -> None:
        super().__init__(f"Unknown workspace: {workspace_id}")


class InvalidSchedule(SchedulerOperationError):
    code = "invalid_schedule"


class AlreadyCompleted(SchedulerOperationError):
    code = "already_completed"

    def __init__(self) -> None:
        super().__init__("One-time task already ran")


class WorkspaceNotRepository(SchedulerOperationError):
    """A task asked for a worktree of a project that has no Git repository.

    Refused at save rather than at run time: a task storing the setting on a
    plain folder fails every run with the same message, which is a schedule
    that can never succeed.
    """

    code = "workspace_not_git"


class WorktreeRefUnusable(SchedulerOperationError):
    """The branch or base a task's worktree asked for cannot produce one.

    Same reasoning as :class:`WorkspaceNotRepository`, for the two inputs that
    were previously only read at run time: a base ref that does not resolve,
    or a branch already checked out somewhere else, fails ``git worktree add``
    on every fire. The task then spends its whole failure budget and
    auto-pauses with the reason only in its run log.
    """

    code = "worktree_ref_unusable"


def _inspect_worktree_settings(
    workspace_root: str | None,
    branch: str | None,
    base_ref: str | None,
    *,
    branch_is_free: bool,
) -> None:
    """Raise unless this project could give a task the worktree it asks for.

    Blocking by nature -- it opens the repository and runs git -- so it is
    called through a thread and never from the event loop.

    ``branch_is_free`` is False only when the branch asked for is already this
    task's own: its checkout is on that branch, so "in use" is its own
    reflection. It is not enough that the task has a checkout somewhere -- a
    task changing its branch is asking for a different one.
    """
    from local_runtime.git.service import GitRepository, valid_ref
    from local_runtime.git.worktrees import GitWorktrees

    if not workspace_root:
        raise WorkspaceNotRepository(
            "This project has no folder on this machine, so it cannot have a "
            "worktree."
        )
    try:
        repo = GitRepository(workspace_root)
    except Exception:
        # Not a repository, no Git installed, or the folder is gone: none of
        # those can produce a worktree, so they are all "no" here.
        raise WorkspaceNotRepository(
            "This project is not a Git repository, so it cannot have a worktree. "
            "Either pick a Git project or let runs work in the project folder."
        ) from None

    if base_ref:
        try:
            valid_ref(base_ref)
        except ValueError:
            raise WorktreeRefUnusable(
                f"{base_ref!r} is not a name Git accepts, so a worktree cannot "
                "be made from it. Leave it empty to branch from HEAD."
            ) from None
    # A run branches from the base ref, or from HEAD when none was asked for,
    # so whichever it is has to name a commit. HEAD is checked too because a
    # repository with no commits does not have one: it is a real repository,
    # so nothing above refuses it, and every run then fails inside
    # ``git worktree add`` on the HEAD it was told to branch from.
    ref = base_ref or "HEAD"
    _, code = repo.run(
        ["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
        allowed=(0, 1),
    )
    if code != 0 and base_ref:
        raise WorktreeRefUnusable(
            f"There is no {base_ref!r} in this project to branch from. Pick a "
            "branch, tag or commit it has, or leave it empty for HEAD."
        )
    if code != 0:
        raise WorktreeRefUnusable(
            "This project has no commits yet, so a worktree has nothing to "
            "branch from. Make a first commit, or let runs work in the "
            "project folder."
        )

    if not branch:
        return
    # Git's own branch rule, not just ``valid_ref``: that helper accepts names
    # git refuses as branches -- ``HEAD`` and ``@`` among them -- and
    # ``GitWorktrees.add`` runs this same check, so anything it would refuse
    # has to be refused here or it saves and fails every run. ``HEAD`` is the
    # one that gets furthest: the branch is created and the checkout comes back
    # detached, warning that the refname is ambiguous.
    try:
        valid_ref(branch)
        # 128 is what git exits for a name it will not take as a branch.
        _, code = repo.run(
            ["check-ref-format", "--branch", branch], allowed=(0, 1, 128)
        )
    except Exception:
        code = 1
    if code != 0:
        raise WorktreeRefUnusable(
            f"{branch!r} is not a name Git accepts for a branch. Leave it empty "
            "to name the branch after the task."
        )
    if not branch_is_free:
        return
    for entry in GitWorktrees(repo).list():
        if entry.get("branch") == branch:
            raise WorktreeRefUnusable(
                f"{branch!r} is already checked out at {entry['path']}, and Git "
                "cannot check one branch out twice. Pick another name, or leave "
                "it empty to name the branch after the task."
            )


async def ensure_worktree_settings(
    service: SchedulerService,
    *,
    workspace_id: str,
    worktree_enabled: bool | None,
    worktree_branch: str | None,
    worktree_base_ref: str | None,
    branch_already_ours: bool = False,
) -> None:
    """The one check both save doors make before storing a worktree setting.

    ``create_task`` calls it and so does the PATCH route, because the invariant
    is that a task carrying this setting can actually get a checkout -- and the
    run-time alternative is a schedule that fails every fire and auto-pauses
    with its reason buried in the run log. Keeping it here rather than in the
    router is what stops the two doors drifting, the way the rest of this
    module is arranged.

    Values are the *effective* ones: the caller resolves a PATCH against the
    stored row before asking, since turning the setting on without sending a
    branch means the branch the task already has.

    ``branch_already_ours`` suppresses only the "already checked out" refusal,
    for the one case where the branch asked for is the one this task's own
    checkout sits on.
    """
    if not worktree_enabled:
        return
    try:
        workspace = await service.workspace_store.get(workspace_id)
    except KeyError:
        raise UnknownWorkspace(workspace_id) from None
    await asyncio.to_thread(
        _inspect_worktree_settings,
        getattr(workspace, "workspace_root", None),
        worktree_branch,
        worktree_base_ref,
        branch_is_free=not branch_already_ours,
    )


async def announce(
    service: SchedulerService,
    task: ScheduledTaskRow,
    *,
    scheduled: Literal["created", "updated", "resumed"] | None = None,
    cancelled: Literal["deleted", "paused"] | None = None,
) -> None:
    """Publish a task-lifecycle fact. Notification delivery is best-effort —
    it must never turn a successful operation into an error."""
    publisher = service.publisher
    if publisher is None:
        return
    try:
        label = await service.workspace_label(task.workspace_id)
        if scheduled is not None:
            publisher.task_scheduled(task, reason=scheduled, workspace_label=label)
        elif cancelled is not None:
            publisher.task_cancelled(task, reason=cancelled, workspace_label=label)
    except Exception:  # pragma: no cover - defensive
        logger.warning("Failed to publish scheduler task lifecycle", exc_info=True)


async def load_task(service: SchedulerService, task_id: str) -> ScheduledTaskRow:
    task = await service.store.get(task_id)
    if task is None:
        raise TaskNotFound()
    return task


async def create_task(
    service: SchedulerService, body: ScheduledTaskCreate
) -> ScheduledTaskRow:
    try:
        # Only to reject an unknown id before anything else happens; the
        # worktree check below reads the row it needs for itself.
        await service.workspace_store.get(body.workspace_id)
    except KeyError:
        raise UnknownWorkspace(body.workspace_id) from None

    await ensure_worktree_settings(
        service,
        workspace_id=body.workspace_id,
        worktree_enabled=body.worktree_enabled,
        worktree_branch=body.worktree_branch,
        worktree_base_ref=body.worktree_base_ref,
    )

    task = await service.store.create(status="active", **body.model_dump())
    try:
        service.register(task)
    except ScheduleValidationError as exc:
        # Nothing half-made survives a schedule the trigger engine refused.
        await service.store.delete(task.id)
        raise InvalidSchedule(str(exc)) from exc
    updated = await service.store.update(task.id, next_run_at=service.next_run_at(task.id))
    task = updated or task
    await announce(service, task, scheduled="created")
    return task


async def pause_task(service: SchedulerService, task_id: str) -> ScheduledTaskRow:
    await load_task(service, task_id)
    service.unregister(task_id)
    updated = await service.store.update(task_id, status="paused", next_run_at=None)
    if updated is None:
        raise TaskNotFound()
    await announce(service, updated, cancelled="paused")
    return updated


async def update_task(
    service: SchedulerService, task_id: str, body: ScheduledTaskUpdate,
) -> ScheduledTaskRow:
    """Validate before saving, then keep the stored task and trigger in step."""
    task = await load_task(service, task_id)
    fields = body.model_dump(exclude_unset=True)
    if fields.get("schedule_type") and fields["schedule_type"] != task.schedule_type:
        for stale in ("interval_seconds", "cron_expression", "execute_at"):
            fields.setdefault(stale, None)
    # The same check create makes, through the same function, so the two doors
    # cannot drift: a task that can never run is worse than one that refuses to
    # save. Before the write, so a 422 leaves the row untouched. The values are
    # the effective ones -- a PATCH that turns the setting on without sending a
    # branch means whatever branch the row already holds.
    worktree_names = ("worktree_enabled", "worktree_branch", "worktree_base_ref")
    effective = {name: fields.get(name, getattr(task, name, None)) for name in worktree_names}
    changing = {
        name for name in worktree_names
        if name in fields and fields[name] != getattr(task, name, None)
    }
    # Only when one of the three is actually changing. Firing on every PATCH to
    # a worktree task meant renaming one re-opened the repository and ran git,
    # and refused the rename outright while the project folder was unreachable
    # -- a setting nobody touched blocking an edit that has nothing to do with
    # it.
    if effective["worktree_enabled"] and changing:
        await ensure_worktree_settings(
            service,
            workspace_id=task.workspace_id,
            worktree_enabled=True,
            worktree_branch=effective["worktree_branch"],
            worktree_base_ref=effective["worktree_base_ref"],
            # Its own branch only while the branch is not the thing being
            # changed. Turning the setting off leaves `worktree_workspace_id`
            # set, so "has a checkout" alone would wave through a re-enable
            # that names a branch some other worktree holds.
            branch_already_ours=(
                bool(task.worktree_workspace_id)
                and "worktree_branch" not in changing
            ),
        )
    # Before the write, not after it. A 422 from here must leave the task
    # exactly as it was, rather than committing a schedule the trigger engine
    # then refuses -- which left the row carrying a cron it would never honour
    # while the old job stayed registered against the previous one.
    candidate = task.model_copy(update=fields)
    if candidate.status == "active":
        try:
            service.ensure_schedulable(candidate)
        except ScheduleValidationError as exc:
            raise InvalidSchedule(str(exc)) from exc
    updated = await service.store.update(task_id, **fields)
    if updated is None:
        raise TaskNotFound()
    if updated.status == "active":
        service.register(updated)
        updated = await service.store.update(task_id, next_run_at=service.next_run_at(task_id)) or updated
        await announce(service, updated, scheduled="updated")
    return updated


def _runs_in_the_future(task: ScheduledTaskRow) -> bool:
    """Whether a one-time task's moment is still ahead of us."""
    execute_at = getattr(task, "execute_at", None)
    if not execute_at:
        return False
    try:
        at = datetime.fromisoformat(str(execute_at))
    except ValueError:
        return False
    if at.tzinfo is None:
        at = at.replace(tzinfo=UTC)
    return at > datetime.now(UTC)


async def resume_task(service: SchedulerService, task_id: str) -> ScheduledTaskRow:
    task = await load_task(service, task_id)
    if (
        task.schedule_type == "one_time"
        and task.status == "completed"
        and not _runs_in_the_future(task)
    ):
        # "Schedule again" saves the new date first and then resumes. Refusing
        # on status alone made that sequence dead-end: the edit was already
        # committed, the resume returned "One-time task already ran", and the
        # task sat completed with the user's new date and no next run. A
        # one-time task whose moment is still ahead has not already run.
        raise AlreadyCompleted()
    # Checked before the row is touched: an unschedulable task left active is
    # worse than one left paused, because it reads as scheduled in the UI and
    # will never fire.
    try:
        service.ensure_schedulable(task)
    except ScheduleValidationError as exc:
        raise InvalidSchedule(str(exc)) from exc
    # Resuming a failed task gets a fresh failure budget, otherwise the very
    # next error would re-pause it.
    updated = await service.store.update(task_id, status="active")
    if updated is None:
        raise TaskNotFound()
    if task.status == "failed":
        updated = await service.store.reset_failures(task_id) or updated
    service.register(updated)
    updated = await service.store.update(task_id, next_run_at=service.next_run_at(task_id)) or updated
    await announce(service, updated, scheduled="resumed")
    return updated


async def delete_task(
    service: SchedulerService, task_id: str, *, delete_chats: bool = False
) -> None:
    # Read the row before it goes, so the notification can describe it.
    task = await service.store.get(task_id)
    if delete_chats:
        # Before the task goes: the run rows are what name its chats.
        await service.delete_task_chats(task_id)
    service.unregister(task_id)
    if not await service.store.delete(task_id):
        raise TaskNotFound()
    if task is not None:
        await announce(service, task, cancelled="deleted")
