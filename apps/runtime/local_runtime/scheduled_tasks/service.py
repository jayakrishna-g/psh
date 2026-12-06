"""SchedulerService — trigger management + task execution for scheduled tasks.

Design (see the Cairnly Scheduler TDD):

- APScheduler's ``AsyncIOScheduler`` is used as a *trigger engine only*: its
  job store stays in-memory and the ``scheduled_task`` table is the single
  source of truth. On start, every active task is re-registered from SQLite.
- Each fire re-reads the task row (a stale in-memory registration can never
  act on deleted or edited state), creates a chat where the run writes -- the
  task's workspace, or its checkout when ``worktree_enabled`` (see
  ``service_worktrees``) -- and drains ``SessionManager.run_prompt`` itself:
  the prompt_queue is a *client-replayed* FIFO.
- Concurrency: one in-flight run per task (overlap is recorded as a
  ``skipped_missed`` run), plus a small global semaphore so background runs
  never starve interactive use.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Protocol
from zoneinfo import ZoneInfo

import structlog
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.schedulers.base import STATE_STOPPED
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.date import DateTrigger
from apscheduler.triggers.interval import IntervalTrigger
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.elicitation import ElicitationResponse
from cairnly_sdk.mcp.elicitation import find_handler as find_elicitation_handler

from local_runtime.chat.steering import steering_wakeup
from local_runtime.harness.tools.approval import is_approval_pending, resolve_approval
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.scheduled_tasks import ownership
from local_runtime.scheduled_tasks.service_base import _short
from local_runtime.scheduled_tasks.service_chats import ScheduledTaskChats, _ChatUnavailable
from local_runtime.scheduled_tasks.service_worktrees import ScheduledTaskWorktrees
from local_runtime.scheduled_tasks.summary import describe_schedule, format_duration
from local_runtime.scheduled_tasks.summary import workspace_label as _workspace_label
from local_runtime.scheduled_tasks.suspend import SuspendWatcher
from local_runtime.scheduled_tasks.trigger_loop import TICK_SECONDS, TriggerLoop
from local_runtime.schemas.scheduler import ScheduledTaskRow

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.scheduled_tasks.publisher import SchedulerPublisher
    from local_runtime.settings import RuntimeSettings

logger = structlog.get_logger(__name__)

#: Consecutive failures after which a task is auto-paused (status=failed).
AUTO_PAUSE_THRESHOLD = 5
#: Concurrent scheduled runs per machine.
MAX_CONCURRENT_RUNS = 2
# How often to re-notify about a run parked on a question. One alert at
# suspend time is easy to miss, after which the only signal is a badge.
INPUT_REMINDER_SECONDS = 30 * 60
# How often to check whether the question has been answered. Much shorter than
# the reminder interval on purpose: the check is a couple of dict lookups, and
# on the reminder's own half-hour cadence a task would go on reading "Needs
# you" for up to thirty minutes after someone answered it.
RESOLUTION_POLL_SECONDS = 5.0
# How stale a missed run may be and still be worth doing. A briefing the
# laptop slept through overnight is still wanted; one from last month is not.
CATCHUP_WINDOW_SECONDS = 7 * 24 * 60 * 60
# How long a run nobody is watching waits on a question before giving up on an
# answer. No permission mode is truly unattended -- ask_user_question is a
# builtin on every workspace and any MCP server can raise an elicitation -- so
# without a bound a task that ran alone all week stalls the morning the model
# got unsure. Long enough to answer the notification; short enough to finish.
UNATTENDED_TIMEOUT_SECONDS = 60 * 60
# How long a run may last while it waits for background work its turns
# started. A watch that never exits would otherwise hold the run open, and
# with it the task's next fires, for ever.
MAX_RUN_SECONDS = 3 * 60 * 60
# How often a waiting run looks at its chat again unprompted: a watch
# cancelled from the Tasks panel, or an update a user's turn took, sends no
# wakeup.
WAKEUP_RECHECK_SECONDS = 5.0
# Tasks sharing a fire time would otherwise start together, contend for the
# two concurrency slots, and hit the provider in the same second.
MAX_JITTER_SECONDS = 300

#: Nothing fires in the first two minutes after start: the runtime is still
#: connecting MCP servers and the user is opening their first chat. A fire
#: due inside it is not lost -- it waits, and runs when the grace ends.
STARTUP_GRACE_SECONDS = 120
MISSED_FIRE_REASON = "Missed — the machine was off or asleep at the scheduled time."
#: Cap on per-run event-log entries persisted to scheduled_task_run.detail.
RUN_LOG_MAX_ENTRIES = 30
#: How many of a task's runs are swept for chats when it is deleted. Well past
#: what the run history itself keeps, so the sweep is not the limiting factor.
RUN_CHAT_SWEEP_LIMIT = 500
#: Turn statuses that report the LLM transport's retry ladder. Recording these
#: is what separates "the model refused" from "we never reached the model".
_RETRY_STATUSES = frozenset({"llm_retrying", "llm_retry_exhausted"})


class ScheduleValidationError(ValueError):
    """A task's schedule fields don't form a valid trigger."""


def _utcnow() -> str:
    return datetime.now(UTC).isoformat()


_CRON_DOW_NAMES = ("sun", "mon", "tue", "wed", "thu", "fri", "sat")


def _crontab_day_of_week(field: str) -> str:
    """Rewrite a crontab day-of-week field as day names.

    Standard crontab numbers days 0=Sunday; APScheduler's ``day_of_week``
    numbers them 0=Monday. Handing the raw field to APScheduler shifts every
    weekday by one — "0 9 * * 1-5" fires Tuesday through *Saturday*. Names
    mean the same thing in both schemes, so emitting them removes the
    ambiguity instead of trading one numbering for another.

    Preserves ranges, lists and steps; passes through anything already named.
    """
    if field in ("*", "?"):
        return field

    def as_name(token: str) -> str:
        return _CRON_DOW_NAMES[int(token) % 7] if token.isdigit() else token

    chunks: list[str] = []
    for chunk in field.split(","):
        body, sep, step = chunk.partition("/")
        if "-" in body:
            start, _, end = body.partition("-")
            body = f"{as_name(start)}-{as_name(end)}"
        else:
            body = as_name(body)
        chunks.append(body + sep + step)
    return ",".join(chunks)


def _run_seconds(run: Any) -> float | None:
    """Wall-clock duration of a finished run, for the notification card."""
    started, finished = getattr(run, "started_at", None), getattr(run, "finished_at", None)
    if not started or not finished:
        return None
    try:
        start = started if isinstance(started, datetime) else datetime.fromisoformat(str(started))
        end = finished if isinstance(finished, datetime) else datetime.fromisoformat(str(finished))
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return None
    return max(0.0, (end - start).total_seconds())


class SchedulerChatStream(Protocol):
    """The slice of the Socket.IO server a scheduled run needs.

    A run's turn is driven inside the runtime, so nothing forwards its events
    to the chat room the way ``handle_prompt`` does for an interactive turn.
    Without this the desktop shows an empty chat for the whole run and the
    transcript only appears when the turn ends and the pane re-reads it.
    """

    async def begin(
        self, chat_id: str, *, submission_id: str, submission_payload_hash: str
    ) -> None:
        """Open a stream session so events carry stream_id/seq and a pane
        joining mid-run receives a catch-up snapshot."""

    async def emit(self, chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        """Forward one turn event to the chat room."""

    async def end(self, chat_id: str) -> None:
        """Mark the session terminal once the turn is over."""


@dataclass(frozen=True)
class _TurnResult:
    error_message: str | None
    finish_reason: str | None
    suspended_seconds: float


class _TimedOut:
    """The run waited past ``MAX_RUN_SECONDS`` for background work."""


_TIMED_OUT = _TimedOut()


class _Slot:
    """A concurrency slot that can be handed back early, and only once.

    A run parked on an unanswered question consumes nothing, so it has no
    business holding a slot: with a limit of two, two such runs would stop
    every scheduled task on the machine indefinitely and silently.
    """

    __slots__ = ("_semaphore", "_held")

    def __init__(self, semaphore: asyncio.Semaphore) -> None:
        self._semaphore = semaphore
        self._held = False

    async def acquire(self) -> None:
        await self._semaphore.acquire()
        self._held = True

    def release(self) -> None:
        if self._held:
            self._held = False
            self._semaphore.release()


class SchedulerService(ScheduledTaskChats, ScheduledTaskWorktrees):
    """Owns the APScheduler instance and executes fired tasks."""

    def __init__(
        self,
        *,
        store: SchedulerTaskStore,
        session_manager: SessionManager,
        settings: RuntimeSettings,
        publisher: SchedulerPublisher | None = None,
        chat_stream: SchedulerChatStream | None = None,
    ) -> None:
        self._store = store
        self._manager = session_manager
        self._settings = settings
        self._publisher = publisher
        self._chat_stream = chat_stream
        self._auto_pause_threshold = getattr(
            settings, "scheduler_auto_pause_threshold", AUTO_PAUSE_THRESHOLD
        )
        self._startup_grace = getattr(
            settings, "scheduler_startup_grace_seconds", STARTUP_GRACE_SECONDS
        )
        self._scheduler = AsyncIOScheduler(timezone=UTC)
        self._semaphore = asyncio.Semaphore(
            getattr(settings, "scheduler_max_concurrent_runs", MAX_CONCURRENT_RUNS)
        )
        self._in_flight: set[str] = set()
        #: Chats with a run open: from its first turn until the chat is idle.
        self._run_chats: set[str] = set()
        #: Set when a task update arrives in a waiting run's chat (``wake``).
        self._wakes: dict[str, asyncio.Event] = {}
        self._max_run_seconds = getattr(settings, "scheduler_max_run_seconds", MAX_RUN_SECONDS)
        #: task id -> its stable fire offset in seconds. Recorded at
        #: registration, where the row (and so the cadence the cap depends on)
        #: is in hand, and read back by `next_run_at` -- which has only an id.
        self._fire_offsets: dict[str, float] = {}
        # Manual "run now" tasks need strong references until they finish.
        self._background: set[asyncio.Task[Any]] = set()
        self._started = False
        # The trigger engine ticks on its own thread; the runtime's loop is
        # where every fire is actually executed. Both are set at start().
        self._triggers = TriggerLoop()
        self._runtime_loop: asyncio.AbstractEventLoop | None = None
        self._tick: asyncio.Task[None] | None = None
        #: Long-lived tasks living on the trigger loop (tick, startup grace),
        #: so stop() can take them down before the loop goes.
        self._trigger_tasks: set[asyncio.Task[Any]] = set()

    @property
    def store(self) -> SchedulerTaskStore:
        return self._store

    @property
    def workspace_store(self) -> Any:
        return self._manager.workspace_store

    @property
    def publisher(self) -> SchedulerPublisher | None:
        """Exposed so the HTTP router can publish task-lifecycle facts."""
        return self._publisher

    async def workspace_unavailable_reason(self, workspace_id: str) -> str | None:
        """Why this task cannot run, or None when the workspace is usable.

        A workspace removed from the desktop leaves the runtime's row behind,
        so a task keeps firing against a folder that is gone and fails deep
        inside the agent. Catch it up front and say so plainly.
        """
        try:
            workspace = await self.workspace_store.get(workspace_id)
        except Exception:
            return (
                "This task's workspace no longer exists. Delete the task, or "
                "recreate the workspace and schedule it again."
            )
        root = getattr(workspace, "workspace_root", None)
        key = getattr(workspace, "workspace_key", None) or ""
        # Only local roots are checkable here; a remote workspace's path is
        # not expected to exist on this machine.
        is_local = not key or key.startswith("local://")
        # The stat goes to a thread: this is awaited on the request path of
        # GET /api/scheduler/tasks, which the page refetches every minute and
        # on every scheduler event. A root on a disconnected network mount can
        # take seconds to answer, and on the event loop that is seconds of no
        # chat streaming for anyone.
        if is_local and root and not await asyncio.to_thread(Path(root).exists):
            return (
                f"The workspace folder is missing: {root}. Restore it, or "
                "delete this task."
            )
        return None

    async def workspace_label(self, workspace_id: str) -> str | None:
        """Readable workspace name for notifications; None when unresolvable."""
        try:
            workspace = await self.workspace_store.get(workspace_id)
        except Exception:  # pragma: no cover - workspace may be gone
            return None
        return _workspace_label(getattr(workspace, "workspace_root", None))

    # ── lifecycle ────────────────────────────────────────────────────────

    async def start(self) -> None:
        # Where the work happens. Captured before the trigger loop exists, so
        # a fire can never reach a loop this service did not start on.
        self._runtime_loop = asyncio.get_running_loop()
        if self._scheduler.state == STATE_STOPPED:
            self._triggers.start()
            # APScheduler binds to the loop it is started on, so it is started
            # from that loop, paused: nothing fires until the grace is over.
            self._triggers.run_soon(self._start_triggers())
            self._triggers.call(self._arm_tick)
            self._triggers.call(self._arm_grace)
        self._started = True
        interrupted = await self._store.reconcile_interrupted_runs(
            error="Interrupted — the runtime restarted while this run was in progress."
        )
        if interrupted:
            logger.info("Reconciled interrupted scheduled runs", count=interrupted)
        tasks = await self._store.list_active()
        now = datetime.now(UTC)
        for task in tasks:
            try:
                await self._reconcile_missed(task, now)
                self.register(task)
            except ScheduleValidationError as exc:
                # A row with an invalid schedule should never exist (the router
                # validates), but never let one poison startup.
                logger.warning(
                    "Skipping scheduled task with invalid schedule",
                    task_id=task.id,
                    error=str(exc),
                )
            except Exception:
                # Anything else -- a store that raises on a locked database, a
                # timestamp this code cannot subtract -- costs that one task
                # its schedule, not the runtime its startup. `main.py` awaits
                # start() bare inside `initialized_lifespan`, where a pre-yield
                # exception surfaces as runtime_storage_initialization_failed:
                # the app refuses to open at all. The application scheduler
                # beside it already takes this line deliberately.
                logger.warning(
                    "Skipping scheduled task that failed to restore",
                    task_id=task.id,
                    exc_info=True,
                )
        try:
            await self._sync_next_run_times()
        except Exception:  # pragma: no cover - defensive, same reasoning
            logger.warning("Could not sync scheduled next-run times", exc_info=True)
        logger.info("Scheduler started", active_tasks=len(tasks))

    async def stop(self) -> None:
        if not self._started:
            return
        self._started = False
        self._scheduler.shutdown(wait=False)
        # Cancel what lives on the trigger loop before the loop goes, or the
        # tick is reported as a task destroyed while pending.
        try:
            self._triggers.run_soon(self._cancel_trigger_tasks(), timeout=2)
        except (RuntimeError, TimeoutError):  # the loop is already gone
            pass
        self._triggers.stop()
        self._runtime_loop = None
        for bg in list(self._background):
            bg.cancel()
        # In-flight runs are cancelled with the loop; their queue rows are
        # reconciled as interrupted on the next boot (issue #196).

    # ── the trigger loop ─────────────────────────────────────────────────

    async def _start_triggers(self) -> None:
        """Start APScheduler on the trigger loop, paused for the grace."""
        self._scheduler.start(paused=self._startup_grace > 0)

    def _arm_tick(self) -> None:
        """Wake APScheduler once a minute; see ``trigger_loop`` for why."""
        self._tick = asyncio.get_event_loop().create_task(self._tick_forever())
        self._trigger_tasks.add(self._tick)

    async def _tick_forever(self) -> None:
        while True:
            try:
                await asyncio.sleep(TICK_SECONDS)
                if self._scheduler.state != STATE_STOPPED:
                    self._scheduler.wakeup()
            except asyncio.CancelledError:
                raise
            except Exception:  # pragma: no cover - defensive
                logger.warning("Scheduler wake tick failed", exc_info=True)

    def _arm_grace(self) -> None:
        if self._startup_grace <= 0:
            return

        async def resume_after_grace() -> None:
            await asyncio.sleep(self._startup_grace)
            if self._scheduler.state != STATE_STOPPED:
                # Anything due meanwhile fires now, coalesced into one run.
                self._scheduler.resume()
                logger.info("Scheduler startup grace over", seconds=self._startup_grace)

        self._trigger_tasks.add(asyncio.get_event_loop().create_task(resume_after_grace()))

    async def _cancel_trigger_tasks(self) -> None:
        tasks = list(self._trigger_tasks)
        self._trigger_tasks.clear()
        self._tick = None
        for task in tasks:
            task.cancel()
        for task in tasks:
            try:
                await task
            except (asyncio.CancelledError, Exception):  # either ends it
                pass

    def _enqueue(self, task_id: str, *, manual: bool = False) -> None:
        """Hand a fire to the runtime's loop. Called on the trigger loop.

        The trigger loop never awaits the run: a run takes minutes and would
        hold up every other trigger behind it.
        """
        loop = self._runtime_loop
        if loop is None or loop.is_closed():
            logger.warning("Dropping fire: no runtime loop", task_id=task_id)
            return
        try:
            asyncio.run_coroutine_threadsafe(self._fire(task_id, manual=manual), loop)
        except RuntimeError:  # the runtime loop closed mid-dispatch
            logger.warning("Dropping fire: runtime loop closed", task_id=task_id)

    # ── trigger registration ─────────────────────────────────────────────

    def _timezone_for(self, task: ScheduledTaskRow) -> ZoneInfo:
        for name in (task.timezone, self._settings.user_timezone):
            if name:
                try:
                    return ZoneInfo(name)
                except Exception:
                    logger.warning("Unknown timezone on task", task_id=task.id, timezone=name)
        return ZoneInfo("UTC")

    def build_trigger(self, task: ScheduledTaskRow) -> IntervalTrigger | CronTrigger | DateTrigger:
        """Trigger for the task's schedule; raises ScheduleValidationError."""
        tz = self._timezone_for(task)
        if task.schedule_type == "manual":
            raise ScheduleValidationError("manual tasks have no trigger")
        if task.schedule_type == "interval":
            if not task.interval_seconds or task.interval_seconds < 60:
                raise ScheduleValidationError("interval_seconds must be >= 60")
            return IntervalTrigger(seconds=task.interval_seconds, timezone=tz)
        if task.schedule_type == "cron":
            if not task.cron_expression:
                raise ScheduleValidationError("cron_expression is required")
            parts = task.cron_expression.split()
            if len(parts) != 5:
                raise ScheduleValidationError(
                    f"invalid cron expression: expected 5 fields, got {len(parts)}"
                )
            minute, hour, day, month, day_of_week = parts
            try:
                # NOT CronTrigger.from_crontab: it forwards the day-of-week
                # field verbatim to day_of_week, which counts 0=Monday, while
                # crontab counts 0=Sunday. That shifts every weekday by a day
                # ("0 9 * * 1-5" fires Tue-Sat). See _crontab_day_of_week.
                return CronTrigger(
                    minute=minute,
                    hour=hour,
                    day=day,
                    month=month,
                    day_of_week=_crontab_day_of_week(day_of_week),
                    timezone=tz,
                )
            except ValueError as exc:
                raise ScheduleValidationError(f"invalid cron expression: {exc}") from exc
        if task.schedule_type == "one_time":
            if not task.execute_at:
                raise ScheduleValidationError("execute_at is required")
            try:
                run_date = datetime.fromisoformat(task.execute_at)
            except ValueError as exc:
                raise ScheduleValidationError(f"invalid execute_at: {exc}") from exc
            if run_date.tzinfo is None:
                run_date = run_date.replace(tzinfo=tz)
            return DateTrigger(run_date=run_date)
        raise ScheduleValidationError(f"unknown schedule_type: {task.schedule_type}")

    def ensure_schedulable(self, task: ScheduledTaskRow) -> None:
        """Raise ``ScheduleValidationError`` if this row could not register.

        So a caller can check a row it is *about* to write. ``register`` is
        otherwise the only code that parses a schedule, and it runs after the
        write -- which left a rejected PATCH committed and a resumed task
        active with no trigger. Mirrors register's own treatment of manual
        tasks, which have no trigger to validate.
        """
        if task.schedule_type == "manual":
            return
        self.build_trigger(task)

    def register(self, task: ScheduledTaskRow) -> None:
        """Add or replace the in-memory trigger for an active task.

        A ``manual`` task has no trigger: it stays active and runnable on
        demand, so any previous registration is simply dropped.
        """
        if task.schedule_type == "manual":
            self.unregister(task.id)
            return
        self._fire_offsets[task.id] = self._fire_delay(task.id, task.interval_seconds)
        self._scheduler.add_job(
            self._enqueue,
            trigger=self.build_trigger(task),
            args=[task.id],
            id=task.id,
            replace_existing=True,
            # Coalesced and with no deadline: a fire the machine slept through
            # runs once on wake, however late. A grace window here would drop
            # the fire instead -- 15 minutes of it skipped a nightly task every
            # night the lid was shut. How late is "missed" is still decided,
            # but by _reconcile_missed at boot, which can tell the difference
            # between late and stale.
            coalesce=True,
            misfire_grace_time=None,
            max_instances=1,
        )

    def upcoming_runs(
        self,
        task: ScheduledTaskRow,
        *,
        count: int = 5,
        after: datetime | None = None,
    ) -> list[str]:
        """The next ``count`` fire times for a schedule, newest last.

        Uses the same trigger the scheduler would register, so the preview
        cannot drift from what actually runs. Returns [] for schedules that
        never fire on their own (manual), and stops early for one-time tasks.

        ``after`` overrides the starting instant. Callers previewing a
        schedule want "from now"; anything asserting *which* days a schedule
        lands on has to pin a reference, or the answer changes with the clock.
        """
        if task.schedule_type == "manual":
            return []
        trigger = self.build_trigger(task)
        times: list[str] = []
        previous: datetime | None = None
        now = after or datetime.now(UTC)
        for _ in range(count):
            nxt = trigger.get_next_fire_time(previous, previous or now)
            if nxt is None:
                break
            times.append(nxt.isoformat())
            previous = nxt
        return times

    async def delete_task_chats(self, task_id: str) -> int:
        """Archive every chat this task's runs created; returns how many.

        Deleting a task otherwise leaves its chats behind with nothing left
        pointing at them — a nightly task can strand hundreds. Call this
        *before* deleting the task, while the run rows still name the chats.

        Best effort per chat: one that is already gone must not stop the rest,
        and none of it may stop the task deletion the user actually asked for.
        """
        seen: list[str] = []
        for run in await self._store.list_runs(task_id, limit=RUN_CHAT_SWEEP_LIMIT):
            if run.chat_id and run.chat_id not in seen:
                seen.append(run.chat_id)
        deleted = 0
        for chat_id in seen:
            try:
                await self._manager.chat_repository.archive_chat(chat_id)
                await self._manager.close_chat(chat_id)
                deleted += 1
            except Exception:
                logger.warning(
                    "Failed to delete a scheduled run's chat",
                    task_id=task_id,
                    chat_id=chat_id,
                    exc_info=True,
                )
        return deleted

    def unregister(self, task_id: str) -> None:
        self._fire_offsets.pop(task_id, None)
        job = self._scheduler.get_job(task_id)
        if job is not None:
            self._scheduler.remove_job(task_id)

    def next_run_at(self, task_id: str) -> str | None:
        job = self._scheduler.get_job(task_id)
        run_time = getattr(job, "next_run_time", None) if job is not None else None
        return self._with_offset(task_id, run_time)

    def _with_offset(self, task_id: str, run_time: datetime | None) -> str | None:
        """The trigger's fire time plus the task's spread offset.

        What gets stored and shown has to be when the run *starts*. `_fire`
        sleeps the offset first, so reporting the trigger's own time left
        every row claiming a moment it would not honour: with the offset
        spread over five minutes, most tasks spent the minutes after their
        fire time reading "Due now", every time they fired.
        """
        if run_time is None:
            return None
        return (run_time + timedelta(seconds=self._fire_offsets.get(task_id, 0))).isoformat()

    async def _sync_next_run_times(self) -> None:
        for job in self._scheduler.get_jobs():
            stamped = self._with_offset(job.id, getattr(job, "next_run_time", None))
            if stamped is not None:
                await self._store.update(job.id, next_run_at=stamped)

    def _fire_delay(self, task_id: str, interval_seconds: float | None) -> float:
        """A stable per-task offset, so tasks sharing a fire time spread out.

        Derived from the task id rather than ``random`` or ``hash()``: the
        builtin is salted per process, which would move a task's minute on
        every restart. Never more than half a task's own cadence, so a
        5-minute job is not delayed into its next fire.
        """
        cap = MAX_JITTER_SECONDS
        if interval_seconds:
            cap = min(cap, max(1.0, interval_seconds / 2))
        digest = hashlib.sha256(task_id.encode("utf-8")).digest()
        return int.from_bytes(digest[:4], "big") % int(cap + 1)

    async def _reconcile_missed(self, task: ScheduledTaskRow, now: datetime) -> None:
        """Record a run that was due before this boot and never happened.

        Every overdue fire counts, however briefly overdue. This used to skip
        anything inside the misfire grace on the grounds that APScheduler
        would fire the coalesced run itself -- true for a job it already
        holds, and false here, which is the only place this runs. At boot
        ``register()`` installs a *fresh* trigger, so APScheduler takes
        ``trigger.get_next_fire_time(None, now)`` and schedules the next fire
        from now; the one that was due a few minutes before the restart is
        simply not in it. Nothing else would ever notice it.

        A past-due one_time task is executed immediately, late.
        """
        if not task.next_run_at:
            return
        try:
            expected = datetime.fromisoformat(task.next_run_at)
        except ValueError:
            return
        if expected.tzinfo is None:
            # Stored timestamps are written aware; a naive one is a row from
            # somewhere else. Read it as UTC rather than letting the
            # subtraction below raise TypeError over it.
            expected = expected.replace(tzinfo=UTC)
        overdue = (now - expected).total_seconds()
        if overdue <= 0:
            return
        await self._store.record_skip(task.id, error=MISSED_FIRE_REASON)

        # Recording the miss is not the same as doing the work. Run exactly one
        # catch-up for the most recent missed time and discard anything older,
        # so a machine that slept through six days does not wake to six runs.
        #
        # The bound covers one-time tasks too. It used to return above this,
        # before the window was consulted at all -- so a one-off scheduled for
        # a Friday ran in full when the app was next opened two months later,
        # which is exactly the case the window exists for. A one-off is also
        # the kind of task most likely to go stale ("remind the team before
        # Tuesday's review"), and the only kind whose moment cannot come round
        # again.
        if overdue > CATCHUP_WINDOW_SECONDS:
            logger.info(
                "Missed run too stale to catch up",
                task_id=task.id,
                overdue_seconds=round(overdue),
            )
            if task.schedule_type == "one_time":
                # It has no later fire to wait for, so leaving it active would
                # leave a row reading "Due now" against a moment that passed
                # months ago, re-examined on every boot for ever.
                await self._store.update(task.id, status="completed", next_run_at=None)
                self.unregister(task.id)
            return
        if task.schedule_type == "one_time":
            logger.info("Running past-due one-time task late", task_id=task.id)
        else:
            logger.info("Running missed task once on wake", task_id=task.id)
        self.run_now(task.id)

    # ── execution ────────────────────────────────────────────────────────

    def run_now(self, task_id: str) -> None:
        """Manual out-of-schedule run (also used for late one-time tasks)."""
        bg = asyncio.get_running_loop().create_task(self._fire(task_id, manual=True))
        self._background.add(bg)
        bg.add_done_callback(self._background.discard)

    async def _fire(self, task_id: str, *, manual: bool = False) -> None:
        try:
            if not manual:
                # Stagger only scheduled fires: a person who pressed Run now is
                # watching, and must not be made to wait for a spread offset.
                delay = self._fire_offsets.get(task_id)
                if delay is None:
                    task = await self._store.get(task_id)
                    delay = self._fire_delay(
                        task_id, task.interval_seconds if task else None
                    )
                if delay:
                    await asyncio.sleep(delay)
            await self._execute(task_id, manual=manual)
        except Exception:
            # The executor records outcomes itself; this catches bugs in the
            # bookkeeping path so APScheduler never sees an unhandled error.
            logger.error("Scheduled run crashed", task_id=task_id, exc_info=True)

    def is_running_in(self, chat_id: str) -> bool:
        """Whether a run is open in this chat: from its first turn until the
        chat is idle, waits for background work included."""
        return chat_id in self._run_chats

    async def _execute(self, task_id: str, *, manual: bool) -> None:
        task = await self._store.get(task_id)
        if task is None:
            self.unregister(task_id)
            return
        if task.status != "active" and not manual:
            self.unregister(task_id)
            return
        if await ownership.defer_manager_source(self._manager, self._store, task):
            return
        try:
            await self._manager.workspace_store.get(task.workspace_id)
        except KeyError:
            # FK cascade removes tasks with their workspace; a live trigger can
            # still fire once in the gap between delete and unregister.
            self.unregister(task_id)
            return
        unavailable = None if manual else await self.workspace_unavailable_reason(task.workspace_id)
        if unavailable:
            # The workspace row outlived its folder. No number of retries
            # brings a deleted folder back, so stop scheduling now: the old
            # behaviour spent the whole failure budget first — five runs, five
            # cards and 25 minutes on a five-minute task — and then recorded
            # the task as *failed*, blaming it for its workspace going away.
            # A manual run is left alone: someone asking for it now should get
            # the error, not a silently paused task.
            await self._store.start_run(
                task_id, chat_id=None, outcome="skipped_missed", error=unavailable
            )
            updated = await self._store.update(task_id, status="paused", next_run_at=None)
            self.unregister(task_id)
            if updated is not None:
                label = await self.workspace_label(task.workspace_id)
                self._publish(
                    "task_cancelled",
                    lambda publisher: publisher.task_cancelled(
                        updated, reason="paused", workspace_label=label, error=unavailable
                    ),
                )
            logger.info(
                "Scheduled task paused: workspace unavailable",
                task_id=task_id,
                reason=unavailable,
            )
            return
        if task_id in self._in_flight:
            await self._store.record_skip(
                task_id, error="Skipped — the previous run was still in progress."
            )
            return
        if self._manager.holding_new_turns:
            # Offline / session lost: don't burn the failure budget on turns
            # that cannot reach the gateway.
            await self._store.record_skip(
                task_id, error="Skipped — the runtime is offline or signed out."
            )
            return

        self._in_flight.add(task_id)
        slot = _Slot(self._semaphore)
        try:
            await slot.acquire()
            await ownership.run_for_source_owner(self._manager, self._store, task, lambda: self._run_chat_turn(task, slot=slot))
        finally:
            # Idempotent: the turn may already have handed it back on suspend.
            slot.release()
            self._in_flight.discard(task_id)

    async def _stream_begin(
        self, chat_id: str, submission_id: str, payload_hash: str
    ) -> None:
        """Open the run's stream session. Best effort — a run whose output
        cannot be streamed must still run."""
        if self._chat_stream is None:
            return
        try:
            await self._chat_stream.begin(
                chat_id,
                submission_id=submission_id,
                submission_payload_hash=payload_hash,
            )
        except Exception:  # pragma: no cover - defensive
            logger.warning("Failed to open the run stream", chat_id=chat_id, exc_info=True)

    async def _stream_emit(self, chat_id: str, event: dict[str, Any]) -> None:
        if self._chat_stream is None:
            return
        try:
            await self._chat_stream.emit(chat_id, str(event.get("type", "unknown")), event)
        except Exception:  # pragma: no cover - defensive
            # One dropped frame must not abort the turn; the pane re-reads the
            # durable transcript when the run completes.
            logger.warning("Failed to stream a run event", chat_id=chat_id, exc_info=True)

    async def _stream_end(
        self, chat_id: str, error: str | None, *, turn_was_terminal: bool = False
    ) -> None:
        if self._chat_stream is None:
            return
        try:
            # Only for a turn that raised before emitting a terminal event of
            # its own. `error is not None` alone was true on the ordinary
            # failure path too -- where the turn's own `error` frame had
            # already been forwarded and had closed the stream session -- so
            # the chat got a second one, after the end, with no stream
            # metadata on it.
            if error is not None and not turn_was_terminal:
                await self._chat_stream.emit(chat_id, "error", {"error": error})
            await self._chat_stream.end(chat_id)
        except Exception:  # pragma: no cover - defensive
            logger.warning("Failed to close the run stream", chat_id=chat_id, exc_info=True)

    def _publish(self, what: str, emit: Callable[[SchedulerPublisher], Any]) -> None:
        """Emit a scheduler fact. Notification delivery must never fail a run,
        so a publish error is logged and swallowed."""
        publisher = self._publisher
        if publisher is None:
            return
        try:
            emit(publisher)
        except Exception:  # pragma: no cover - defensive
            logger.warning(f"Failed to publish scheduler.{what}", exc_info=True)

    async def _workspace_default_preferences(
        self, workspace_id: str
    ) -> dict[str, Any] | None:
        """Composer preferences of the workspace's most recent chat with a model.

        The whole preference set, not just the model: a run inherits the
        workspace's thinking level and disabled MCP servers too, which is what
        "workspace defaults" means in the TDD, and the caller overwrites what
        the task pins on top. The model is the only *required* part -- a chat's
        ``composer_preferences.llm_id`` is the single source for it.

        Asked of the task's own workspace, not the checkout a worktree run
        works in: a checkout is made empty, so it answers None and fails the
        run before it can create the chat that would have given it a model.
        """
        try:
            chats = await self._manager.chat_repository.list_chats(
                workspace_id=workspace_id, limit=25
            )
        except Exception:  # pragma: no cover - defensive
            logger.warning("Failed to list chats for default model", exc_info=True)
            return None
        for chat in chats:
            metadata = chat.metadata if isinstance(chat.metadata, dict) else {}
            prefs = metadata.get("composer_preferences")
            if isinstance(prefs, dict) and prefs.get("llm_id"):
                return prefs
        return None

    async def _remind_input(
        self,
        task: ScheduledTaskRow,
        *,
        chat_id: str,
        workspace_label: str | None,
        pending: list[tuple[str, str]],
        note: Callable[..., None],
        on_resolved: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Re-notify while a run is still parked on a question.

        Ends three ways: the question is answered (noticed here, because a
        resumed turn looks like any other stream event from the run's side),
        nobody answers for the unattended timeout and it is declined, or the
        turn ends and cancels this task.
        """
        waited = 0.0
        since_reminder = 0.0
        # Ids this loop has actually watched waiting. Absence alone cannot
        # mean "answered": a question whose id never shows up in the registry
        # (another mechanism owns it, or it arrived without one) would read as
        # answered on the first tick, and the run would be left suspended with
        # the reminders switched off and no decline coming.
        seen_waiting: set[str] = set()
        try:
            while waited < UNATTENDED_TIMEOUT_SECONDS:
                # Answers are noticed on their own short cadence; reminders
                # still go out on theirs. Never sleep past a reminder, so a
                # test (or a user) that shortens the reminder interval below
                # the poll interval still gets its reminders on time.
                step = min(RESOLUTION_POLL_SECONDS, INPUT_REMINDER_SECONDS)
                await asyncio.sleep(step)
                waited += step
                since_reminder += step
                if self._drop_answered(pending, seen_waiting):
                    # Answered: the task is no longer waiting on anyone, and
                    # the history has to say so or the list keeps reading
                    # "Needs you" for the rest of the run.
                    note("input_resolved", "Answered — the run carried on.")
                    if on_resolved is not None:
                        await on_resolved()
                    return
                if since_reminder < INPUT_REMINDER_SECONDS:
                    continue
                since_reminder = 0.0
                self._publish(
                    "run_input_required",
                    lambda publisher: publisher.run_input_required(
                        task, chat_id=chat_id, workspace_label=workspace_label
                    ),
                )
            self._decline_pending(pending, note)
            if on_resolved is not None:
                await on_resolved()
        except asyncio.CancelledError:
            pass

    @staticmethod
    def _drop_answered(
        pending: list[tuple[str, str]], seen_waiting: set[str]
    ) -> bool:
        """Forget the questions that have been answered; True when the run is
        waiting on nobody.

        Resolution happens in the approval and elicitation registries, which
        are the only things that know an answer arrived. A question is only
        counted as answered once this has seen it waiting there first, so an
        id those registries never knew about keeps its reminders and its
        decline rather than being quietly written off.
        """
        for entry in list(pending):
            kind, question_id = entry
            still_waiting = (
                is_approval_pending(question_id)
                if kind == "approval"
                else find_elicitation_handler(question_id) is not None
            )
            if still_waiting:
                seen_waiting.add(question_id)
            elif question_id in seen_waiting:
                pending.remove(entry)
        return bool(seen_waiting) and not pending

    def _decline_pending(
        self, pending: list[tuple[str, str]], note: Callable[..., None]
    ) -> None:
        """Answer the run's open questions with a refusal so the turn resumes.

        Declining is what the approval layer already does on its own timeout,
        so the agent handles it as an ordinary "no" and finishes with what it
        has, rather than the run hanging until someone happens to look.
        """
        for kind, question_id in list(pending):
            try:
                if kind == "approval":
                    answered = resolve_approval(
                        question_id,
                        ApprovalResponseMessage(request_id=question_id, decisions={}),
                    )
                else:
                    handler = find_elicitation_handler(question_id)
                    answered = handler is not None and handler.resolve(
                        question_id,
                        ElicitationResponse(
                            elicitation_id=question_id, action="decline"
                        ),
                    )
            except Exception:  # pragma: no cover - never break the run
                logger.warning("Could not decline", question_id=question_id, exc_info=True)
                continue
            if answered:
                pending.remove((kind, question_id))
                note(
                    "unattended_declined",
                    "Nobody answered, so the question was declined and the run "
                    "carried on with what it had.",
                    question_id=question_id,
                )

    async def _drive_turn(
        self,
        task: ScheduledTaskRow,
        *,
        run: Any,
        chat_id: str,
        slot: _Slot | None,
        note: Callable[..., None],
        run_log: list[dict[str, Any]],
        ws_label: str | None,
        prompt: str,
        submission_id: str,
        **turn: Any,
    ) -> _TurnResult:
        """One of a run's turns, streamed to its chat, with the run's protections.

        The first carries the task's instructions; a later one delivers the
        update a watched background task sent. ``turn`` is what differs.
        """
        error_message: str | None = None
        finish_reason: str | None = None
        turn_was_terminal = False
        input_flagged = False
        # Question ids this turn is waiting on, so an unanswered one can be
        # declined rather than left to hang.
        pending_questions: list[tuple[str, str]] = []
        reminder: asyncio.Task[None] | None = None
        payload_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        # Open the stream session before the first event so the desktop
        # sees this turn exactly like a turn it started itself.
        await self._stream_begin(chat_id, submission_id, payload_hash)
        suspend_watch = SuspendWatcher()
        try:
            async with suspend_watch:
                async for event in self._manager.run_prompt(
                    chat_id,
                    prompt=prompt,
                    # Idempotency pair: the persistence layer requires the
                    # id and payload digest together (or neither).
                    submission_id=submission_id,
                    submission_payload_hash=payload_hash,
                    **turn,
                ):
                    # Forward first: the desktop renders from these events, and
                    # the bookkeeping below must never delay them.
                    await self._stream_emit(chat_id, event)
                    etype = event.get("type")
                    if etype in ("done", "error"):
                        # The turn closed itself; _stream_end must not add
                        # another terminal frame on top.
                        turn_was_terminal = True
                    if etype == "error":
                        raw = event.get("error") or event.get("message") or "agent error"
                        note(
                            "error",
                            str(raw)[:300],
                            # The provider's own words about the refusal; the
                            # message is often just "Connection error."
                            status_code=event.get("status_code"),
                            error_body=_short(event.get("error_body"), 300),
                        )
                        if error_message is None:
                            error_message = str(raw)[:500]
                    elif etype == "done":
                        # The only place a deliberate stop is visible. The
                        # agent's stop path yields a normal `done` with
                        # finish_reason "user_stopped" and the generator
                        # completes, so nothing else distinguishes it from
                        # a run that simply finished.
                        finish_reason = event.get("finish_reason")
                    elif etype == "status" and event.get("status") in _RETRY_STATUSES:
                        # The transport's backoff ladder is the difference
                        # between "the model said no" and "we never reached
                        # it"; without these the run history shows only the
                        # final one-line exception.
                        note(
                            "retry",
                            str(event.get("message") or "Retrying the model request"),
                            attempt=event.get("retry_attempt"),
                            max_retries=event.get("max_retries"),
                            wait_seconds=event.get("wait_seconds"),
                            exhausted=event.get("status") == "llm_retry_exhausted" or None,
                        )
                    elif etype in ("approval_request", "elicitation_request", "questions"):
                        # Approvals and elicitations are answered through
                        # different resolvers, so remember which is which.
                        approval_id = event.get("request_id")
                        elicit_id = event.get("elicitation_id")
                        if isinstance(approval_id, str):
                            pending_questions.append(("approval", approval_id))
                        elif isinstance(elicit_id, str):
                            pending_questions.append(("elicitation", elicit_id))
                        note(
                            "input_required",
                            "Waiting for your input — open the run's chat to respond.",
                        )
                        if not input_flagged:
                            input_flagged = True
                            # Persist immediately so the run history shows the
                            # waiting state while the turn is suspended, and
                            # notify the user (native, via the saga).
                            await self._store.update_run_detail(run.id, run_log)
                            self._publish(
                                "run_input_required",
                                lambda publisher: publisher.run_input_required(
                                    task, chat_id=chat_id, workspace_label=ws_label
                                ),
                            )
                            # The run is now waiting on a person, not
                            # working: give the slot back so other tasks
                            # keep running, and keep reminding until it is
                            # answered -- one alert is easy to miss.
                            if slot is not None:
                                slot.release()
                            async def _input_resolved() -> None:
                                # Back to working: the next question has to
                                # notify again, and the history must stop
                                # saying the run needs someone.
                                nonlocal input_flagged
                                input_flagged = False
                                await self._store.update_run_detail(run.id, run_log)

                            reminder = asyncio.create_task(
                                self._remind_input(
                                    task,
                                    chat_id=chat_id,
                                    workspace_label=ws_label,
                                    pending=pending_questions,
                                    note=note,
                                    on_resolved=_input_resolved,
                                )
                            )
        except Exception as exc:
            error_message = str(exc)[:500] or type(exc).__name__
            # Provider SDKs collapse very different faults into the same
            # sentence ("Connection error."), so the class name is the
            # only thing that says which one it was.
            note("error", error_message[:300], reason=type(exc).__name__)
        finally:
            if reminder is not None:
                reminder.cancel()
            # However the turn ended, the client must not be left waiting
            # on a stream that will never produce another event.
            await self._stream_end(
                chat_id, error_message, turn_was_terminal=turn_was_terminal
            )
        return _TurnResult(error_message, finish_reason, suspend_watch.suspended_seconds)

    async def _next_wakeup(
        self,
        chat_id: str,
        *,
        run: Any,
        run_log: list[dict[str, Any]],
        note: Callable[..., None],
        slot: _Slot | None,
        deadline: float,
    ) -> list[Any] | _TimedOut | None:
        """Wait for the next thing a run's chat has for the run to do.

        Returns the steered rows a turn should deliver (a watched task's
        update), None once the chat is idle (nothing waiting, nothing watched),
        or ``_TimedOut`` at the run's limit, having stopped watching.
        """
        listener = getattr(self._manager, "task_listener", None)
        queue = getattr(self._manager, "steering_queue", None)
        if listener is None or queue is None:
            return None
        wake = self._wakes.setdefault(chat_id, asyncio.Event())
        loop = asyncio.get_running_loop()
        waiting = False
        while True:
            wake.clear()
            pending = await queue.rows(chat_id)
            if pending and not self._chat_busy(chat_id):
                if waiting and slot is not None:
                    await slot.acquire()
                return pending
            if not pending and not listener.list_active(chat_id):
                return None
            if not waiting:
                waiting = True
                # Waiting is not working: give the slot back so other tasks
                # run, and show why the run is still going.
                if slot is not None:
                    slot.release()
                note("waiting", "Waiting for background work to finish")
                await self._store.update_run_detail(run.id, run_log)
            remaining = deadline - loop.time()
            if remaining <= 0:
                # Its update would otherwise start a turn nobody accounts for.
                listener.forget_chat(chat_id)
                return _TIMED_OUT
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(wake.wait(), timeout=min(remaining, WAKEUP_RECHECK_SECONDS))

    def wake(self, chat_id: str) -> None:
        """A task update arrived in a run's chat: look at it now."""
        wake = self._wakes.get(chat_id)
        if wake is not None:
            wake.set()

    async def _run_chat_turn(
        self, task: ScheduledTaskRow, *, slot: _Slot | None = None
    ) -> None:
        chat_id: str | None = None
        error_message: str | None = None
        finish_reason: str | None = None
        run_log: list[dict[str, Any]] = []
        suspended_seconds = 0.0
        # Resolved once per run: notifications name the workspace, and the
        # lookup must not repeat inside the event loop of a streaming turn.
        ws_label = await self.workspace_label(task.workspace_id)

        def note(kind: str, message: str, **fields: Any) -> None:
            # Bounded per-run event log surfaced in the task's run history.
            # ``fields`` carries the machine-readable cause (reason, attempt
            # counts, status code) alongside the sentence a human reads — the
            # message alone cannot distinguish "the gateway refused us" from
            # "the network was not up yet".
            if len(run_log) < RUN_LOG_MAX_ENTRIES:
                entry = {"at": _utcnow(), "kind": kind, "message": message}
                entry.update({k: v for k, v in fields.items() if v is not None})
                run_log.append(entry)

        unavailable = await self.workspace_unavailable_reason(task.workspace_id)
        run_workspace_id, worktree_error = await self._resolve_run_workspace(task, unavailable)
        preferences = (
            None if unavailable else await self._workspace_default_preferences(task.workspace_id)
        )
        if not unavailable and (task.llm_id or task.permission_mode or task.auto_mode):
            # Explicit per-task settings win; anything not pinned here still
            # inherits from the workspace's most recent chat.
            #
            # permission_mode matters more for a scheduled run than an
            # interactive one: plain "edit" makes writes and commands wait for
            # an approval nobody is present to give, so the run hangs until the
            # user opens its chat.
            #
            # Auto mode is the way out of that for a task that must act: it is
            # "edit" with a review model answering the approvals, so the run
            # both does the work and finishes. It travels as the same pair the
            # composer sends -- mode "edit" plus auto_mode -- and never on its
            # own, so a task carrying auto_mode with some other mode cannot
            # produce a posture the composer has no name for.
            #
            # A pinned mode carries auto_mode with it, including when it is
            # False. Sending only half the pair left the other half to be
            # inherited, so a task saved as "Ask me" in a workspace whose last
            # chat had Auto on ran in Auto: it approved its own writes and
            # finished, having been told to ask a person about every one. A
            # task that pins nothing still inherits both, as before.
            preferences = {
                **(preferences or {}),
                **({"llm_id": task.llm_id} if task.llm_id else {}),
                **(
                    {"mode": task.permission_mode, "auto_mode": task.auto_mode}
                    if task.permission_mode
                    else {}
                ),
                **({"mode": "edit", "auto_mode": True} if task.auto_mode else {}),
            }
        # A model is the one non-negotiable: the agent cannot be built without
        # it. Checking the resolved value (not just "did we get preferences")
        # covers a task that pins only a permission mode.
        if worktree_error or unavailable or not (preferences or {}).get("llm_id"):
            error_message = worktree_error or unavailable or (
                "No model configured for this workspace yet — open a chat in the "
                "workspace and pick a model once; scheduled runs reuse the "
                "workspace's most recent model."
            )
            run = await self._store.start_run(task.id, chat_id=None)
            note("error", error_message, reason="worktree_unavailable" if worktree_error else None)
        else:
            assert preferences is not None  # the check above found its llm_id
            try:
                chat_id = await self._chat_for_run(task, run_workspace_id, preferences)
            except _ChatUnavailable as exc:
                # A person is in the task's own chat. Starting a run there
                # would interleave two turns in one transcript, so the fire is
                # skipped rather than failed: nothing is wrong with the task.
                await self._store.record_skip(task.id, error=str(exc))
                note("skipped", str(exc))
                return
            run = await self._store.start_run(task.id, chat_id=chat_id)
            note("started", f"Run started with model {preferences.get('llm_id')}")
            await self._store.update_run_detail(run.id, run_log)
            self._publish(
                "run_started",
                lambda publisher: publisher.run_started(
                    task, run_id=run.id, chat_id=chat_id, workspace_label=ws_label
                ),
            )
            self._run_chats.add(chat_id)
            try:
                turn = await self._drive_turn(
                    task,
                    run=run,
                    chat_id=chat_id,
                    slot=slot,
                    note=note,
                    run_log=run_log,
                    ws_label=ws_label,
                    prompt=task.prompt,
                    submission_id=f"sched_{run.id}",
                    # Tells the model the prompt is this task's instructions.
                    scheduled_task={"id": task.id, "title": task.title, "schedule": describe_schedule(task)},
                )
                suspended_seconds = turn.suspended_seconds
                # The run is over when its chat is, not when a turn ends: a
                # turn can end to wait for background work it started, and the
                # update that work sends is the run's next turn. A failed or
                # stopped turn ends the run as before.
                deadline = asyncio.get_running_loop().time() + self._max_run_seconds
                follow_ups = 0
                while turn.error_message is None and turn.finish_reason != "user_stopped":
                    pending = await self._next_wakeup(
                        chat_id, run=run, run_log=run_log, note=note, slot=slot, deadline=deadline
                    )
                    if pending is None:
                        break
                    if isinstance(pending, _TimedOut):
                        message = (
                            "Timed out — background work was still running after "
                            f"{format_duration(self._max_run_seconds)}."
                        )
                        note("error", message)
                        turn = _TurnResult(message, None, 0.0)
                        break
                    follow_ups += 1
                    note("resumed", "Resumed by a background task update")
                    prompt, event = steering_wakeup(pending)
                    turn = await self._drive_turn(
                        task,
                        run=run,
                        chat_id=chat_id,
                        slot=slot,
                        note=note,
                        run_log=run_log,
                        ws_label=ws_label,
                        prompt=prompt,
                        submission_id=f"sched_{run.id}_{follow_ups}",
                        runtime_event=event,
                    )
                    suspended_seconds += turn.suspended_seconds
            finally:
                self._run_chats.discard(chat_id)
                self._wakes.pop(chat_id, None)
            error_message, finish_reason = turn.error_message, turn.finish_reason

        outcome: Literal["success", "error", "interrupted", "cancelled"] = (
            "error" if error_message else "success"
        )
        # A run someone pressed Stop on is not a run that worked. Without this
        # the row reads success, the counters advance as a clean run, and the
        # desktop raises "Scheduled task finished" for work that was killed --
        # while `cancelled`, which the outcome type and the desktop already
        # understand, was never written by anything.
        if outcome == "success" and finish_reason == "user_stopped":
            outcome = "cancelled"
        slept = ""
        if error_message and suspended_seconds > 0:
            # The host slept mid-run. The provider error that surfaced is a
            # symptom — the request's socket died and the retries landed
            # before the network came back — so blaming the task would
            # auto-pause a schedule for the laptop's lid being closed.
            outcome = "interrupted"
            slept = format_duration(suspended_seconds)
            error_message = (
                f"Interrupted — the machine slept for {slept} during the run. "
                f"Underlying error: {error_message}"
            )[:500]
        # One statement of the fact per run: the error carries it for the task
        # card and the run row, and this closing entry timestamps it for the
        # log. Repeating it as its own entry only padded the timeline.
        note(
            "finished",
            {
                "success": "Run finished successfully",
                "cancelled": "Run stopped",
                "interrupted": f"Run cut short — the machine slept for {slept}",
            }.get(outcome, "Run failed"),
            suspended_seconds=round(suspended_seconds, 1) if slept else None,
        )
        result = await self._store.finish_run(
            run.id,
            outcome=outcome,
            error=error_message,
            auto_pause_threshold=self._auto_pause_threshold,
            next_run_at=self.next_run_at(task.id),
        )
        await self._store.update_run_detail(run.id, run_log)
        if result is None:
            return
        finished, updated = result
        auto_paused = False
        if updated.status != "active":
            self.unregister(updated.id)
            if updated.status == "failed":
                auto_paused = True
                logger.warning(
                    "Scheduled task auto-paused after repeated failures",
                    task_id=updated.id,
                    consecutive_failures=updated.consecutive_failures,
                )
        self._publish(
            "run_completed",
            lambda publisher: publisher.run_completed(
                updated,
                chat_id=chat_id,
                outcome=outcome,
                error=error_message,
                task_status=updated.status,
                started_at=str(getattr(finished, "started_at", "") or "") or None,
                duration_seconds=_run_seconds(finished),
                auto_paused=auto_paused,
                workspace_label=ws_label,
            ),
        )
        logger.info(
            "Scheduled run finished",
            task_id=updated.id,
            chat_id=chat_id,
            outcome=outcome,
        )
