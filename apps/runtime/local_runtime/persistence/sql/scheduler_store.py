"""SQLAlchemy-backed scheduler store (scheduled_task + scheduled_task_run CRUD).

The scheduler's SQLite tables are the single source of truth for tasks;
APScheduler runs with an in-memory job store and is re-registered from these
rows on boot. See the Cairnly Scheduler TDD.
"""

from __future__ import annotations

import builtins
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete as sa_delete
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.persistence.sql.models import (
    ChatModel,
    ScheduledTaskModel,
    ScheduledTaskRunModel,
    WorkspaceModel,
)
from local_runtime.persistence.sql.results import affected_rows
from local_runtime.schemas.scheduler import (
    RunOutcome,
    ScheduledTaskRow,
    ScheduledTaskRunRow,
    TaskStatus,
)

_TASK_FIELDS = (
    "title",
    "prompt",
    "schedule_type",
    "interval_seconds",
    "cron_expression",
    "execute_at",
    "timezone",
    "llm_id",
    "permission_mode",
    "auto_mode",
    "workspace_label",
    "delivery",
    "notify_desktop",
    "worktree_enabled",
    "worktree_branch",
    "worktree_base_ref",
    "chat_mode",
    "status",
    "next_run_at",
)

#: Which of those a caller may clear, taken from the columns themselves so the
#: two can never drift. The old hand-kept list named five, so a PATCH clearing
#: `timezone`, `permission_mode` or `workspace_label` returned 200 and kept the
#: old value -- `permission_mode` being the one that matters, since "inherit the
#: workspace default" silently stayed on the previous posture, which decides
#: whether an unattended run waits for an approval nobody will give. `delivery`
#: reads as nullable in the update schema but its column is NOT NULL with a
#: default, so clearing it is not a thing the store can honour.
_CLEARABLE_FIELDS = frozenset(
    name
    for name in _TASK_FIELDS
    if ScheduledTaskModel.__table__.columns[name].nullable
)


def _utcnow() -> str:
    return datetime.now(UTC).isoformat()


def _task_to_domain(m: ScheduledTaskModel) -> ScheduledTaskRow:
    return ScheduledTaskRow(
        id=m.id,
        workspace_id=m.workspace_id,
        title=m.title,
        prompt=m.prompt,
        schedule_type=m.schedule_type,
        interval_seconds=m.interval_seconds,
        cron_expression=m.cron_expression,
        execute_at=m.execute_at,
        timezone=m.timezone,
        llm_id=m.llm_id,
        permission_mode=m.permission_mode,
        auto_mode=bool(m.auto_mode),
        workspace_label=m.workspace_label,
        delivery=m.delivery,
        notify_desktop=bool(m.notify_desktop),
        worktree_enabled=bool(m.worktree_enabled),
        worktree_branch=m.worktree_branch,
        worktree_base_ref=m.worktree_base_ref,
        worktree_workspace_id=m.worktree_workspace_id,
        status=m.status,
        execution_count=m.execution_count,
        last_run_at=m.last_run_at,
        last_chat_id=m.last_chat_id,
        source_chat_id=m.source_chat_id,
        chat_mode=m.chat_mode or "new",
        next_run_at=m.next_run_at,
        consecutive_failures=m.consecutive_failures,
        last_error=m.last_error,
        last_error_at=m.last_error_at,
        created_at=m.created_at,
        updated_at=m.updated_at,
    )


def _run_to_domain(
    m: ScheduledTaskRunModel,
    chat_workspace_id: str | None = None,
    chat_workspace_root: str | None = None,
) -> ScheduledTaskRunRow:
    """A run row, optionally carrying where its chat lives.

    Defaulted rather than required because only the two listings the client
    renders links from join the chat for it; the recovery and bookkeeping
    paths have no use for it and would pay for a join to ignore it.
    """
    return ScheduledTaskRunRow(
        id=m.id,
        task_id=m.task_id,
        chat_id=m.chat_id,
        chat_workspace_id=chat_workspace_id,
        chat_workspace_root=chat_workspace_root,
        started_at=m.started_at,
        finished_at=m.finished_at,
        outcome=m.outcome,
        error=m.error,
        detail=m.detail if isinstance(m.detail, list) else None,
    )


def _skip_entry(model: ScheduledTaskRunModel) -> dict[str, Any] | None:
    """The structured skip record on a run row, if it carries one.

    Rows written before coalescing existed have no entry; they are left alone
    rather than folded into, so history already on disk never changes shape.
    """
    detail = model.detail
    if not isinstance(detail, list) or len(detail) != 1:
        return None
    entry = detail[0]
    return entry if isinstance(entry, dict) and entry.get("kind") == "skipped" else None


class SchedulerTaskStore:
    """CRUD for ``scheduled_task`` / ``scheduled_task_run`` via SQLAlchemy."""

    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._session_factory = session_factory

    # ── tasks ────────────────────────────────────────────────────────────

    async def create(self, **fields: Any) -> ScheduledTaskRow:
        task = ScheduledTaskModel(
            id=f"task_{uuid.uuid4().hex[:12]}",
            workspace_id=fields["workspace_id"],
            # Create-time only, and so deliberately not in _TASK_FIELDS: where
            # a task came from is a fact about its origin, not a setting.
            source_chat_id=fields.get("source_chat_id"),
            **{k: fields[k] for k in _TASK_FIELDS if k in fields},
        )
        async with self._session_factory() as session:
            session.add(task)
            await session.commit()
            await session.refresh(task)
            return _task_to_domain(task)

    async def get(self, task_id: str) -> ScheduledTaskRow | None:
        async with self._session_factory() as session:
            task = await session.get(ScheduledTaskModel, task_id)
            return _task_to_domain(task) if task else None

    async def list(
        self, *, workspace_id: str | None = None
    ) -> builtins.list[ScheduledTaskRow]:
        stmt = select(ScheduledTaskModel).order_by(desc(ScheduledTaskModel.created_at))
        if workspace_id is not None:
            stmt = stmt.where(ScheduledTaskModel.workspace_id == workspace_id)
        async with self._session_factory() as session:
            result = await session.execute(stmt)
            return [_task_to_domain(m) for m in result.scalars()]

    async def list_active(self) -> builtins.list[ScheduledTaskRow]:
        """Tasks to (re-)register triggers for — restore-on-boot path."""
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskModel).where(ScheduledTaskModel.status == "active")
            )
            return [_task_to_domain(m) for m in result.scalars()]

    async def update(self, task_id: str, **fields: Any) -> ScheduledTaskRow | None:
        """Partial update of user-editable and bookkeeping fields."""
        async with self._session_factory() as session:
            task = await session.get(ScheduledTaskModel, task_id)
            if task is None:
                return None
            for key in _TASK_FIELDS:
                if key not in fields:
                    continue
                value = fields[key]
                # An explicit null clears a nullable column: schedule fields the
                # type change left behind (interval -> cron), the per-task model
                # or posture override falling back to the workspace, the next
                # fire time when a task is paused (a stale one renders as a
                # confusing "Next <past time>"). A null for a NOT NULL column is
                # not a value the store can write, so it is ignored rather than
                # raised at commit, which is what it did before.
                if value is None and key not in _CLEARABLE_FIELDS:
                    continue
                setattr(task, key, value)
            task.updated_at = _utcnow()
            await session.commit()
            await session.refresh(task)
            return _task_to_domain(task)

    async def set_status(
        self, task_id: str, status: TaskStatus
    ) -> ScheduledTaskRow | None:
        return await self.update(task_id, status=status)

    async def reset_failures(self, task_id: str) -> ScheduledTaskRow | None:
        """Clear the consecutive-failure state (used when resuming a failed task)."""
        async with self._session_factory() as session:
            task = await session.get(ScheduledTaskModel, task_id)
            if task is None:
                return None
            task.consecutive_failures = 0
            task.last_error = None
            task.last_error_at = None
            task.updated_at = _utcnow()
            await session.commit()
            await session.refresh(task)
            return _task_to_domain(task)

    async def delete(self, task_id: str) -> bool:
        async with self._session_factory() as session:
            result = await session.execute(
                sa_delete(ScheduledTaskModel).where(ScheduledTaskModel.id == task_id)
            )
            await session.commit()
            return bool(affected_rows(result))

    async def set_worktree_workspace(
        self, task_id: str, workspace_id: str | None
    ) -> ScheduledTaskRow | None:
        """Record the workspace a task's checkout registered, or forget it.

        Runtime-owned, and so deliberately not in ``_TASK_FIELDS``: a client
        does not choose where the worktree lands. Clearing it lets a checkout
        Settings → Storage removed be replaced by a fresh one on the next run
        instead of the task pointing at a workspace that is gone.
        """
        async with self._session_factory() as session:
            task = await session.get(ScheduledTaskModel, task_id)
            if task is None:
                return None
            task.worktree_workspace_id = workspace_id
            task.updated_at = _utcnow()
            await session.commit()
            await session.refresh(task)
            return _task_to_domain(task)

    async def is_run_chat(self, chat_id: str) -> bool:
        """Whether a chat was started by a scheduled run."""
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel.id)
                .where(ScheduledTaskRunModel.chat_id == chat_id)
                .limit(1)
            )
            return result.first() is not None

    async def forget_chat(self, chat_id: str) -> int:
        """Drop every reference to a chat the user deleted.

        ``last_chat_id`` and ``scheduled_task_run.chat_id`` are plain columns,
        not foreign keys — and SQLite has foreign_keys OFF here anyway — so a
        deleted chat otherwise leaves the task offering an "Open chat" button
        that goes nowhere. Returns how many rows were cleared.
        """
        cleared = 0
        async with self._session_factory() as session:
            tasks = await session.execute(
                select(ScheduledTaskModel).where(
                    ScheduledTaskModel.last_chat_id == chat_id
                )
            )
            for task in tasks.scalars():
                task.last_chat_id = None
                task.updated_at = _utcnow()
                cleared += 1
            runs = await session.execute(
                select(ScheduledTaskRunModel).where(
                    ScheduledTaskRunModel.chat_id == chat_id
                )
            )
            for run in runs.scalars():
                run.chat_id = None
                cleared += 1
            await session.commit()
        return cleared

    # ── runs ─────────────────────────────────────────────────────────────

    async def start_run(
        self,
        task_id: str,
        *,
        chat_id: str | None,
        outcome: RunOutcome = "running",
        error: str | None = None,
    ) -> ScheduledTaskRunRow:
        """Insert a run row. Pass a terminal ``outcome`` (e.g. skipped_missed)
        to record a run that never actually starts."""
        now = _utcnow()
        run = ScheduledTaskRunModel(
            id=f"run_{uuid.uuid4().hex[:12]}",
            task_id=task_id,
            chat_id=chat_id,
            started_at=now,
            finished_at=None if outcome == "running" else now,
            outcome=outcome,
            error=error,
        )
        async with self._session_factory() as session:
            session.add(run)
            if chat_id is not None:
                # Point the task at this chat now, not when the run finishes:
                # the moment the client most wants to open it is while the run
                # is still going — above all when it is waiting for an answer,
                # which is exactly when "open the run's chat" did nothing.
                task = await session.get(ScheduledTaskModel, task_id)
                if task is not None:
                    task.last_chat_id = chat_id
            await session.commit()
            await session.refresh(run)
            return _run_to_domain(run)

    async def record_skip(
        self, task_id: str, *, error: str
    ) -> ScheduledTaskRunRow:
        """Record a skipped fire, coalescing consecutive identical ones.

        A task left waiting overnight fires every interval and skips every
        time; written one row apiece, a 5-minute task buries a night of real
        history under ~140 identical lines. Consecutive skips with the same
        reason therefore fold into a single row carrying a count -- the count
        lives in ``detail`` so the reason stays machine-readable, and is
        mirrored into ``error`` so existing surfaces show it without change.
        """
        now = _utcnow()
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel)
                .where(ScheduledTaskRunModel.task_id == task_id)
                .order_by(desc(ScheduledTaskRunModel.started_at))
                .limit(1)
            )
            latest = result.scalar_one_or_none()
            if latest is not None and latest.outcome == "skipped_missed":
                entry = _skip_entry(latest)
                if entry is not None and entry.get("message") == error:
                    count = int(entry.get("count", 1)) + 1
                    latest.started_at = now
                    latest.finished_at = now
                    latest.error = f"{error} (×{count})"
                    latest.detail = [
                        {"at": now, "kind": "skipped", "message": error, "count": count}
                    ]
                    await session.commit()
                    await session.refresh(latest)
                    return _run_to_domain(latest)

            run = ScheduledTaskRunModel(
                id=f"run_{uuid.uuid4().hex[:12]}",
                task_id=task_id,
                chat_id=None,
                started_at=now,
                finished_at=now,
                outcome="skipped_missed",
                error=error,
                detail=[{"at": now, "kind": "skipped", "message": error, "count": 1}],
            )
            session.add(run)
            await session.commit()
            await session.refresh(run)
            return _run_to_domain(run)

    async def finish_run(
        self,
        run_id: str,
        *,
        outcome: RunOutcome,
        error: str | None = None,
        auto_pause_threshold: int | None = None,
        next_run_at: str | None = None,
    ) -> tuple[ScheduledTaskRunRow, ScheduledTaskRow] | None:
        """Terminal update of a run plus the owning task's bookkeeping, in one
        transaction: execution_count, last_run_at/last_chat_id, the
        consecutive-failure counter, and auto-pause once the threshold is hit.
        Returns ``(run, task)`` or None if the run vanished (cascade delete).
        """
        if outcome == "running":
            # "Finished, but running" is a row nothing can reconcile:
            # interrupted_runs() selects on outcome == running and would keep
            # returning it forever despite its finished_at.
            raise ValueError("finish_run requires a terminal outcome, not 'running'")
        now = _utcnow()
        async with self._session_factory() as session:
            run = await session.get(ScheduledTaskRunModel, run_id)
            if run is None:
                return None
            if run.outcome != "running":
                # Already finished. Re-running the bookkeeping below would
                # increment execution_count a second time and let a late
                # success overwrite a recorded failure, so return the row as
                # it stands instead.
                task = await session.get(ScheduledTaskModel, run.task_id)
                if task is None:
                    return None
                return _run_to_domain(run), _task_to_domain(task)
            run.finished_at = now
            run.outcome = outcome
            run.error = error

            task = await session.get(ScheduledTaskModel, run.task_id)
            if task is None:
                await session.commit()
                return None

            if outcome in ("success", "error", "interrupted", "cancelled"):
                # A stopped run still ran: it has a chat, and the task card
                # has to be able to reach it. What it must not do is move the
                # failure budget -- see below.
                task.execution_count += 1
                task.last_run_at = now
                task.last_chat_id = run.chat_id
            if outcome == "success":
                task.consecutive_failures = 0
                task.last_error = None
                task.last_error_at = None
            elif outcome == "interrupted":
                # The host suspended mid-run. Report it, but leave the failure
                # budget alone in both directions: the task neither proved
                # itself healthy nor did anything wrong, so a laptop that
                # sleeps nightly must not auto-pause the schedule.
                task.last_error = error
                task.last_error_at = now
            elif outcome == "cancelled":
                # Someone pressed Stop. Like `interrupted`, the task neither
                # proved itself healthy nor did anything wrong, so the failure
                # budget is left exactly where it was -- and unlike the others
                # there is no error to record, because nothing went wrong.
                pass
            elif outcome == "error":
                task.consecutive_failures += 1
                task.last_error = error
                task.last_error_at = now
                if (
                    auto_pause_threshold is not None
                    and task.consecutive_failures >= auto_pause_threshold
                ):
                    task.status = "failed"
            if task.schedule_type == "one_time" and outcome in ("success", "error"):
                task.status = "completed" if task.status == "active" else task.status
            if next_run_at is not None:
                task.next_run_at = next_run_at
            if task.status != "active":
                # Completed / auto-paused tasks have no upcoming fire; a stale
                # timestamp here renders as a confusing "Next <past time>".
                task.next_run_at = None
            task.updated_at = now
            await session.commit()
            await session.refresh(run)
            await session.refresh(task)
            return _run_to_domain(run), _task_to_domain(task)

    async def update_run_detail(
        self, run_id: str, detail: builtins.list[dict[str, Any]]
    ) -> None:
        """Replace the run's bounded event log (written mid-run and at finish)."""
        async with self._session_factory() as session:
            run = await session.get(ScheduledTaskRunModel, run_id)
            if run is None:
                return
            run.detail = detail
            await session.commit()

    async def list_runs(
        self, task_id: str, *, limit: int = 50
    ) -> builtins.list[ScheduledTaskRunRow]:
        async with self._session_factory() as session:
            # Outer-joined to the chat for the workspace it sits in, and to
            # that workspace for its folder, which is what the Desktop needs
            # to register a checkout as one of its projects. Two joins rather
            # than a lookup per row: this listing is a page of 50.
            result = await session.execute(
                select(ScheduledTaskRunModel, ChatModel.workspace_id, WorkspaceModel.workspace_root)
                .outerjoin(ChatModel, ChatModel.id == ScheduledTaskRunModel.chat_id)
                .outerjoin(WorkspaceModel, WorkspaceModel.id == ChatModel.workspace_id)
                .where(ScheduledTaskRunModel.task_id == task_id)
                .order_by(desc(ScheduledTaskRunModel.started_at))
                .limit(limit)
            )
            return [_run_to_domain(m, ws, root) for m, ws, root in result.all()]

    async def list_runs_for_workspace(
        self, workspace_id: str, *, limit: int = 200
    ) -> builtins.list[ScheduledTaskRunRow]:
        """Recent runs across every task in a workspace.

        The sidebar shows one row per run and wants each run's outcome. Asking
        per task would be a request per scheduled task on every render; this is
        one query joined on the owning task.

        Note which workspace does what here: the filter is the *task's*, since
        that is the project the person is looking at, while the chat workspace
        selected alongside is wherever that run's chat was made -- a checkout,
        for a worktree task. They differ for exactly the rows this exists to
        make openable.
        """
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel, ChatModel.workspace_id, WorkspaceModel.workspace_root)
                .join(
                    ScheduledTaskModel,
                    ScheduledTaskModel.id == ScheduledTaskRunModel.task_id,
                )
                .outerjoin(ChatModel, ChatModel.id == ScheduledTaskRunModel.chat_id)
                .outerjoin(WorkspaceModel, WorkspaceModel.id == ChatModel.workspace_id)
                .where(ScheduledTaskModel.workspace_id == workspace_id)
                .order_by(desc(ScheduledTaskRunModel.started_at))
                .limit(limit)
            )
            return [_run_to_domain(m, ws, root) for m, ws, root in result.all()]

    async def tasks_awaiting_input(self) -> set[str]:
        """Task ids whose in-flight run is suspended on a question.

        A scheduled run that hits an approval or elicitation stops until
        someone answers it, and nothing on the task row records that — the
        task still reads "Active", so the list gives no sign that a run is
        sitting there waiting. Derived from the run's event log rather than
        stored, so it cannot drift from what the run actually did.

        Only ``running`` rows are scanned, of which there is at most one per
        in-flight task, so this stays a small query however long the history.
        """
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel).where(
                    ScheduledTaskRunModel.outcome == "running"
                )
            )
            waiting: set[str] = set()
            for run in result.scalars():
                entries = run.detail if isinstance(run.detail, list) else []
                kinds = [e.get("kind") for e in entries if isinstance(e, dict)]
                if "finished" in kinds:
                    continue
                # Asked minus answered, not "has ever asked": the question's
                # own entry stays in the history after it is answered, so
                # counting its presence left the task reading "Needs you" for
                # the rest of the run, long after anyone had anything to do.
                asked = kinds.count("input_required")
                answered = kinds.count("input_resolved") + kinds.count(
                    "unattended_declined"
                )
                if asked > answered:
                    waiting.add(run.task_id)
            return waiting

    async def interrupted_runs(self) -> builtins.list[ScheduledTaskRunRow]:
        """Runs still marked ``running`` — only possible after a crash."""
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel).where(
                    ScheduledTaskRunModel.outcome == "running"
                )
            )
            return [_run_to_domain(m) for m in result.scalars()]

    async def reconcile_interrupted_runs(self, *, error: str) -> int:
        """Close out runs a dead runtime left in ``running``.

        Marks them ``error`` with ``error`` as the message but deliberately
        does NOT touch the owning tasks' bookkeeping: an interrupted run says
        nothing about the task's health, so it must not consume the
        consecutive-failure budget. Returns how many runs were closed.
        """
        now = _utcnow()
        async with self._session_factory() as session:
            result = await session.execute(
                select(ScheduledTaskRunModel).where(
                    ScheduledTaskRunModel.outcome == "running"
                )
            )
            runs = list(result.scalars())
            for run in runs:
                run.outcome = "error"
                run.error = error
                run.finished_at = now
            await session.commit()
            return len(runs)
