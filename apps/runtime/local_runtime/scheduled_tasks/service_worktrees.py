"""Where a scheduled task's runs write: a checkout of its own.

One of the parts ``SchedulerService`` is assembled from, the way
``persistence/chat``'s ``MessageStore`` is assembled from its own bases.

A run creates its chat in a workspace and the agent works in that folder, so a
task that writes files would otherwise edit what the person is working on. With
``worktree_enabled`` the first run that needs a checkout makes one -- a managed
worktree of the task's workspace, registered as a workspace of its own -- and
every run after reuses it. One per task rather than one per run on purpose: a
later run can then read what an earlier one did, which is most of what makes a
recurring task useful.

This module owns the whole question of where a run works: making the checkout,
finding it again on the next run, and adopting one whose workspace row went
away. It reads the service's ``workspace_store``, ``_manager``, ``_settings``
and ``_store``; it does not touch the schedule, the trigger loop or the turn.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from pathlib import Path
from typing import Any

import structlog

from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import GitError, GitRepository, safe_error
from local_runtime.git.worktrees import (
    GitWorktrees,
    managed_worktrees_root,
    safe_segment,
)
from local_runtime.scheduled_tasks.service_base import SchedulerServiceBase
from local_runtime.scheduled_tasks.worktree_errors import WorktreeUnavailable
from local_runtime.schemas.scheduler import ScheduledTaskRow

logger = structlog.get_logger(__name__)


class ScheduledTaskWorktrees(SchedulerServiceBase):
    """The per-task checkout: made once, reused, adopted if orphaned."""

    async def _resolve_run_workspace(
        self, task: ScheduledTaskRow, unavailable: str | None
    ) -> tuple[str, str | None]:
        """Where this run writes, and why it cannot if it cannot.

        Returns the workspace id to run in and an error message, exactly one of
        which is meaningful. A checkout that cannot be made returns the task's
        own workspace *and* an error: the caller fails the run rather than
        falling back, because falling back would do the write the setting
        exists to prevent.
        """
        if unavailable or not task.worktree_enabled:
            return task.workspace_id, None
        try:
            return await self.task_run_workspace(task), None
        except WorktreeUnavailable as exc:
            return task.workspace_id, (
                "This task runs in a worktree of its own, and one could not "
                f"be made: {exc.reason}"
            )

    async def _make_worktree(
        self, task: ScheduledTaskRow, *, reopen: str | None = None
    ) -> dict[str, Any]:
        """Make the task's checkout, registered as a workspace of its own.

        A seam rather than inlined, so a test can stand in for git without a
        repository on disk.

        ``reopen`` is the registration this task had at that path before, if
        any: taking it back is what lets a run recover from a folder deleted
        by hand, and it keeps the workspace id the task's chats were made in.
        """
        lifecycle = WorktreeLifecycle(
            self.workspace_store,
            self._manager,
            data_root=getattr(self._settings, "resolved_data_dir", None),
        )
        return await lifecycle.create(
            task.workspace_id, self._worktree_request(task), reopen_workspace_id=reopen
        )

    def _worktree_folder_prefix(self, task: ScheduledTaskRow) -> str:
        """The part of the checkout's folder name a rename cannot change.

        The title is in the folder name so a person can tell the checkouts
        apart on disk, but the title is editable and the folder is not, so
        nothing may *find* the checkout by it. This prefix is what matching
        uses instead.

        Stable because the id survives every step of ``safe_segment``: it is
        ASCII, so normalization leaves it; it has no character the sanitizer
        rewrites and no doubled dash to collapse; and the long-name truncation
        keeps the first 107 bytes, far more than the prefix needs. Ids are all
        one length, so no task's prefix is a prefix of another's.
        """
        return safe_segment(f"task-{task.id}")

    def _worktree_request(self, task: ScheduledTaskRow) -> dict[str, Any]:
        """What to ask the worktree lifecycle for.

        The folder is named after the task and the task's id, not its title
        alone: two tasks may be called the same thing, and a checkout that
        two of them shared would quietly mix their work.
        """
        return {
            "workspaceName": safe_segment(f"{self._worktree_folder_prefix(task)}-{task.title}")[
                :200
            ],
            "branchName": task.worktree_branch or self._default_worktree_branch(task),
            "baseRef": task.worktree_base_ref or "HEAD",
            # A branch of this name left over from an earlier checkout is what
            # the task is meant to keep working on, not a collision.
            "allowExistingBranch": True,
        }

    def _default_worktree_branch(self, task: ScheduledTaskRow) -> str:
        """A branch name nothing else is likely to hold, derived from the task.

        A task whose runs keep working on some branch is a choice the user
        makes explicitly; this is only the name for the default case.
        """
        # The `task-` prefix keeps the slug non-empty whatever the title is:
        # a title of nothing but punctuation reduces to the prefix alone.
        slug = re.sub(r"[^a-z0-9]+", "-", f"task-{task.title}".lower()).strip("-")
        digest = hashlib.sha256(task.id.encode()).hexdigest()[:6]
        return f"{slug[:200]}-{digest}"

    async def task_run_workspace(self, task: ScheduledTaskRow) -> str:
        """The workspace a run of this task should happen in.

        A task with ``worktree_enabled`` gets a checkout of its own, made on
        the first run that needs one and reused by every run after, so an
        unattended run never edits the folder a person is working in and each
        run can see what the last one did. Any other task runs in its
        workspace, which is what every task did before worktrees existed.

        Failing to make one is an error rather than a quiet fall back to the
        workspace folder: the whole reason for the setting is that a run must
        not write there, and a run that silently did would be the one thing
        the user asked to be spared.
        """
        if not task.worktree_enabled:
            return task.workspace_id
        # Read before the checks below clear it. A folder deleted by hand
        # leaves this registration owning a path with nothing at it, and a new
        # checkout there would be refused by it; handing it back as `reopen`
        # is what turns that into one bad run instead of every run after.
        recorded_id = task.worktree_workspace_id
        existing = await self._recorded_worktree(task)
        if existing is not None:
            return existing
        # The row numbered a checkout that no longer answers. If the worktree
        # itself is still on disk — its workspace row was deleted, or a second
        # checkout was never the problem — adopt it instead of asking git for a
        # branch that path already holds. Minting a second one fails for good,
        # and a task that can never run again is worse than one whose folder
        # is slightly stale.
        adopted = await self._adopt_orphaned_worktree(task)
        if adopted is not None:
            return adopted
        try:
            created = await self._make_worktree(task, reopen=recorded_id)
        except (GitError, ValueError, OSError) as exc:
            raise WorktreeUnavailable(safe_error(str(exc))) from exc
        workspace_id = str(created["workspaceId"])
        await self._store.set_worktree_workspace(task.id, workspace_id)
        logger.info(
            "Made the checkout a scheduled task runs in",
            task_id=task.id,
            workspace_id=workspace_id,
            path=created.get("workspaceRoot"),
        )
        return workspace_id

    async def _recorded_worktree(self, task: ScheduledTaskRow) -> str | None:
        """The task's existing checkout, if the row still has one and it exists.

        A checkout Settings → Storage removed leaves a workspace id behind, so
        the row is verified against the store rather than trusted: a run
        pointed at a folder that is gone would fail deep inside the agent.
        """
        workspace_id = task.worktree_workspace_id
        if not workspace_id:
            return None
        try:
            workspace = await self.workspace_store.get(workspace_id)
        except KeyError:
            # The row is gone: Storage removed the worktree, or the workspace
            # was deleted. Narrow on purpose -- a store failure must surface,
            # not read as "the checkout vanished" and mint a second one.
            workspace = None
        root = getattr(workspace, "workspace_root", None)
        if not root or not await asyncio.to_thread(Path(root).exists):
            await self._store.set_worktree_workspace(task.id, None)
            logger.info(
                "A scheduled task's checkout is gone; the next run makes a new one",
                task_id=task.id,
                workspace_id=workspace_id,
            )
            return None
        return workspace_id

    async def _adopt_orphaned_worktree(self, task: ScheduledTaskRow) -> str | None:
        """Re-register a task's existing checkout whose workspace row vanished.

        Settings → Storage removes a worktree's workspace row and its folder
        together, but the folder can also go away by hand, or the row can be
        deleted while the folder stays. Recreating is then impossible: the
        task's branch is still attached to the old worktree, and git refuses to
        check the same branch out twice. Adopting the folder keeps the runs
        going, on the commits they already made.

        Returns the workspace id to run in, or None when there is nothing to
        adopt and a fresh checkout is the right answer.
        """
        root = await self._worktree_path(task)
        if root is None:
            return None
        try:
            workspace = await self.workspace_store.upsert(str(root))
        except Exception:  # pragma: no cover - defensive
            logger.warning(
                "Could not adopt a scheduled task's existing checkout",
                task_id=task.id,
                path=str(root),
                exc_info=True,
            )
            return None
        await self._store.set_worktree_workspace(task.id, workspace.id)
        logger.info(
            "Adopted a scheduled task's existing checkout",
            task_id=task.id,
            workspace_id=workspace.id,
            path=str(root),
        )
        return workspace.id

    async def _worktree_path(self, task: ScheduledTaskRow) -> Path | None:
        """Where this task's checkout lives, if it is still on disk.

        Found by asking git which worktrees the task's repository has, not by
        recomputing the managed path: the task names its folder, so a
        registered worktree under the managed root whose folder name is this
        task's is the task's own. Recomputation would also depend on the
        process home matching wherever the checkout was actually made.

        Matched on the id prefix rather than the whole name, because the rest
        of the name is the title and the title can be edited after the folder
        exists. Recomputing the whole name meant a renamed task looked for a
        folder that had never existed, found nothing, and asked git for a
        second checkout of a branch the first one still held -- which git
        refuses, so every run from then on failed. The prune below is reached
        through here too, so a rename hid that as well.
        """
        try:
            source = await self.workspace_store.get(task.workspace_id)
        except KeyError:
            return None
        source_root = getattr(source, "workspace_root", None)
        if not source_root:
            return None
        prefix = self._worktree_folder_prefix(task)
        return await asyncio.to_thread(self._registered_checkout, source_root, prefix)

    @staticmethod
    def _names_this_task(folder: str, prefix: str) -> bool:
        """Whether a folder name is this task's, whatever its title says now.

        The exact match is for a task whose title contributed nothing: an
        empty title, or one of nothing but punctuation, leaves the prefix
        alone after ``safe_segment`` strips the trailing dash.
        """
        return folder == prefix or folder.startswith(f"{prefix}-")

    def _registered_checkout(self, source_root: str, prefix: str) -> Path | None:
        """The task's registered checkout, if its folder is still there.

        Also where a folder deleted by hand gets repaired, because this is
        where we find out. Git keeps the registration, so the path stays "a
        missing but already registered worktree" and every later
        ``worktree add`` on it is refused: without the prune the task's runs
        failed from then on, not just the one that lost its folder.
        """
        try:
            trees = GitWorktrees(GitRepository(source_root))
            managed_root = managed_worktrees_root(trees.home).resolve()
        except Exception:
            # Not a repository, or no git on this machine: nothing to adopt.
            return None
        for entry in trees.list():
            path = Path(entry["path"])
            if entry["bare"] or not self._names_this_task(path.name, prefix):
                continue
            if not path.resolve().is_relative_to(managed_root):
                continue
            if path.is_dir():
                return path
            # The prune is repository-wide -- git has no single-entry form --
            # but it drops only registrations git has itself marked prunable,
            # so another task's live checkout is never a candidate.
            dropped = trees.prune()
            logger.info(
                "Cleared the registration of a deleted scheduled-task checkout",
                path=str(path),
                dropped=dropped,
            )
        return None
