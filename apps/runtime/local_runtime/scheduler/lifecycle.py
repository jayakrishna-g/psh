""":class:`AppScheduler`'s configuration, start, catch-up, nudges and shutdown."""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable, MutableMapping
from datetime import UTC, datetime, timedelta, tzinfo
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from apscheduler.jobstores.memory import MemoryJobStore
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import (
    CANCEL_GRACE_SECONDS,
    DEFAULT_MISFIRE_GRACE_TIME,
    DEFAULT_STARTUP_GRACE,
    JOB_STORE_FILENAME,
    NUDGE_MIN_INTERVAL,
    SIGNALS,
    START_READY_TIMEOUT_SECONDS,
)
from local_runtime.scheduler.contracts import (
    SchedulerMetrics,
    _Declaration,
    _NoMetrics,
    _OnLoopMetrics,
    _Run,
)
from local_runtime.scheduler.job_state import JobStateStore
from local_runtime.scheduler.log import scheduler_logger
from local_runtime.scheduler.runner import _declared, registered_ids
from local_runtime.scheduler.scheduler_base import AppSchedulerBase
from local_runtime.scheduler.session import _Session

if TYPE_CHECKING:
    from local_runtime.scheduler.app_scheduler import AppScheduler

logger = scheduler_logger(__name__)


class AppSchedulerLifecycle(AppSchedulerBase):
    """Configuring, starting and stopping the scheduler, catch-up at start,
    nudges and orphan pruning."""

    # ── lifecycle ────────────────────────────────────────────────────────

    def configure(
        self,
        *,
        data_dir: Path,
        timezone: str | None = None,
        misfire_grace_time: int | None = DEFAULT_MISFIRE_GRACE_TIME,
        dependency_overrides: MutableMapping[Callable[..., Any], Callable[..., Any]] | None = None,
        metrics: SchedulerMetrics | None = None,
        loop: asyncio.AbstractEventLoop | None = None,
        startup_grace: timedelta | None = None,
    ) -> None:
        """Point the scheduler at its job-state file and the user's timezone.
        Call once, before start.

        ``timezone`` is an IANA name. ``None``, blank or unknown means the
        host's own zone — as the rest of the runtime reads an unset
        ``user_timezone`` — resolved through ``tzlocal``, so a cron time
        follows DST. (Only the desktop passes a zone; a runtime started any
        other way must not quietly run "03:15" in UTC.) A host whose zone
        cannot be worked out does not fail this call: see :func:`_host_zone`.

        ``dependency_overrides`` is where jobs' ``Depends(provider)`` services
        come from. Pass ``RuntimeEventApp.dependency_overrides`` itself — the
        same mapping, not a copy — and every provider the composition root
        wires for event handlers (``get_session_manager``, …) serves jobs too.

        ``metrics`` receives each run's counters (:data:`METRIC_JOB_RUNS`,
        :data:`METRIC_JOB_E2E_MS`); without one they are dropped. ``loop`` is
        the runtime's event loop: metrics are delivered on it,
        :meth:`JobContext.on_runtime` runs coroutines on it, and the watchdog
        that notices a job stuck in a blocking call is a timer on it.

        Without ``loop``, samples reach ``metrics`` on the scheduler's own
        thread, so the sink must then be thread-safe. One that is not (the
        event bus, as the runtime passes) needs the loop it belongs to.
        ``scheduler_configured`` logs which applies (``metrics_delivery``).

        ``startup_grace`` (default :data:`DEFAULT_STARTUP_GRACE`) is how long
        after start no job runs.
        """
        if self.running:
            raise RuntimeError("Configure the scheduler before starting it")
        self._refuse_if_another_is_active()
        if dependency_overrides is not None:
            shared._dependency_overrides = dependency_overrides
        shared._loop = loop
        if metrics is not None:
            shared._metrics = _OnLoopMetrics(metrics, loop) if loop is not None else metrics
        self._startup_grace = DEFAULT_STARTUP_GRACE if startup_grace is None else startup_grace
        data_dir.mkdir(parents=True, exist_ok=True)
        store_path = data_dir / JOB_STORE_FILENAME
        shared._state_store = JobStateStore(store_path)
        zone = _known_zone(timezone)
        # Resolved here, never left to APScheduler: its own lookup raises on
        # a host whose zone cannot be worked out, which failed configure().
        resolved, zone_source = (zone, "user") if zone else _host_zone()
        self._aps_options = {
            "job_defaults": {
                "max_instances": 1,
                "coalesce": True,
                "misfire_grace_time": misfire_grace_time,
            },
            "timezone": resolved,
        }
        if not self._scheduler_used:
            self._scheduler.configure(**self._new_aps_options())
        # APScheduler logs every execution at INFO; a firing only queues a job,
        # and run_registered logs the runs that matter.
        logging.getLogger("apscheduler.executors.default").setLevel(logging.WARNING)
        self._configured = True
        logger.info(
            "scheduler_configured",
            job_store=str(store_path),
            timezone=str(resolved),
            timezone_source=zone_source,
            startup_grace_seconds=self._startup_grace.total_seconds(),
            metrics_delivery=_metrics_delivery(),
        )

    def _new_aps_options(self) -> dict[str, Any]:
        # In memory: every start re-adds each job from code, and what must
        # survive a restart is in the state table. A store per scheduler.
        return {**self._aps_options, "jobstores": {"default": MemoryJobStore()}}

    def start(self, *, prune_orphans: bool = True) -> None:
        """Start the scheduler's thread and loop. Cron and interval
        declarations are added now, in the configured timezone; any firing
        missed while the runtime was down is queued at once. No job runs until
        the startup grace has passed.

        ``prune_orphans`` removes jobs whose id has no declaration (added
        through :meth:`add_job`), and the state rows of ids nobody declares
        any more — a renamed id's row would otherwise hand a later job reusing
        that id an outcome it never had.
        """
        if self.running:
            return
        self._refuse_if_another_is_active()
        # before APScheduler starts, so no firing finds no owner
        shared._active = cast("AppScheduler", self)  # only ever composed into one
        self._prune_orphans_at_start = prune_orphans
        with self._lock:
            self._wanted = True
            self._revivals = 0
            self._revive_after = 0.0
        session = self._start_session(
            grace_seconds=self._startup_grace.total_seconds(), carried=[], queued={}
        )
        assert session is not None
        # Wait for catch-up so the caller sees a scheduler that is ready, or
        # the reason it is not. This blocks the calling thread, so the runtime
        # calls start() from a worker thread, never on its event loop.
        if not session.ready.wait(timeout=START_READY_TIMEOUT_SECONDS):
            with session.handoff:
                session.unattended = not session.ready.is_set()
            if session.unattended:
                # Still catching up (a locked state file, most likely), so
                # this must not claim a scheduler that started. The session
                # carries on in its own thread and reports its own outcome:
                # scheduler_started when it is ready, scheduler_start_failed
                # if it is not.
                logger.warning(
                    "scheduler_slow_to_start", waited_seconds=START_READY_TIMEOUT_SECONDS
                )
                self._arm_watchdog()
                return
        if session.start_error is not None:
            self.shutdown(wait=False)
            raise session.start_error
        self._arm_watchdog()
        self._log_started(late=False)

    def _log_started(self, *, late: bool) -> None:
        logger.info(
            "scheduler_started",
            jobs=sorted(registered_ids()),
            startup_grace_seconds=self._startup_grace.total_seconds(),
            late=late,
        )

    def _report_unattended_start(self, error: BaseException | None) -> None:
        """The outcome of a start that :meth:`start` stopped waiting for. On
        the session's thread. A failure here cannot be raised to anyone, so
        it is logged as an error; the session then closes and the scheduler
        reads as not running."""
        if error is None:
            self._log_started(late=True)
            return
        logger.error(
            "scheduler_start_failed",
            error=str(error),
            error_type=type(error).__name__,
            waited_seconds=START_READY_TIMEOUT_SECONDS,
        )

    def _start_session(
        self,
        *,
        grace_seconds: float,
        carried: list[_Run],
        queued: dict[str, tuple[float, bool]],
        unattended: bool = False,
        only_if_wanted: bool = False,
    ) -> _Session | None:
        """Make a session, install it and start its thread. With
        ``only_if_wanted`` (the watchdog's starts, which race a shutdown on
        another thread) nothing is installed or started once the scheduler has
        been shut down: decided under the lock shutdown takes."""
        if self._scheduler_used:
            # An APScheduler belongs to the loop it ran on; a new session
            # gets a new one.
            self._scheduler = AsyncIOScheduler(**self._new_aps_options())
        self._scheduler_used = True
        session = _Session(
            cast("AppScheduler", self),  # only ever composed into one
            self._scheduler,
            grace_seconds=grace_seconds,
            carried_timeouts=carried,
            queued=queued,
        )
        # Nobody waits for a session the watchdog starts: it reports its own
        # start, above all a failed one.
        session.unattended = unattended
        for job_id, declaration in self._declared_schedules():
            self._add(job_id, declaration)
        with self._lock:
            if only_if_wanted and not self._wanted:
                session.loop.close()  # shut down meanwhile: never started
                return None
            self._session = session
        session.thread.start()
        return session

    def _on_session_started(self, session: _Session, carried: list[_Run]) -> None:
        """On a new session's loop, once its APScheduler is running: record
        the timeouts of runs the watchdog abandoned, drop orphans, catch up."""
        for run in carried:
            self._record_timeout(run, time.monotonic() - run.started, log=False)
        # Not on a replacement (it carries the run it replaced): the first
        # start of this process already pruned.
        if self._prune_orphans_at_start and not carried:
            try:
                self.prune_orphans()
            except Exception as exc:
                # Housekeeping of the housekeeping: one locked-file error
                # here must not fail the start, and with it every job.
                logger.warning(
                    "scheduler_prune_failed", error=str(exc), error_type=type(exc).__name__
                )
        self._catch_up(session)

    def _declared_schedules(self) -> tuple[tuple[str, _Declaration], ...]:
        """The cron and interval declarations as a snapshot, taken under the
        registry lock: a module imported late adds one from its own thread,
        and a dict that grows while another thread iterates it raises."""
        with shared._registry_lock:
            return tuple(self._declarations.items())

    def _catch_up(self, session: _Session) -> None:
        """Bring cron and interval jobs up to date with what happened while
        the runtime was down.

        APScheduler starts with an empty store, so it computes each job's next
        run from *now*, which forgets a firing that fell due while nothing was
        running, and restarts an interval's count. The state table remembers:
        measured from the job's last finish (or, for a job that never ran,
        from when it was first declared), a cron firing already due is queued
        now, once, and an interval resumes its count instead of starting over.
        """
        store = shared._state_store
        if store is None:
            return
        try:
            store.ensure_declared(registered_ids())
        except Exception as exc:
            logger.warning("scheduler_catch_up_unavailable", error=str(exc))
            return
        now = datetime.now(UTC)
        for job_id, declaration in self._declared_schedules():
            try:
                self._catch_up_job(session, store, job_id, declaration, now)
            except Exception as exc:
                # One job that cannot be caught up keeps its schedule from
                # now; it must not fail the start, and with it every job.
                logger.warning(
                    "scheduler_job_catch_up_failed",
                    job_id=job_id,
                    error=str(exc),
                    error_type=type(exc).__name__,
                )

    def _catch_up_job(
        self,
        session: _Session,
        store: JobStateStore,
        job_id: str,
        declaration: _Declaration,
        now: datetime,
    ) -> None:
        job = self._scheduler.get_job(job_id)
        state = store.get(job_id)
        if job is None or state is None:
            return
        # declared_at stands in only until the first finish: it is when the
        # job came to exist, not when it last did anything.
        anchor = state.last_finished_at or state.declared_at
        if anchor is None:
            return
        if declaration.interval is not None:
            due = anchor + declaration.interval
        else:
            due = job.trigger.get_next_fire_time(None, anchor)
        if due is None:
            return
        if due <= now:
            # Queued directly: APScheduler keeps its own next firing, which
            # for an interval is one period from now — after this run.
            logger.info("scheduler_job_catch_up", job_id=job_id, missed_at=due.isoformat())
            session.enqueue(job_id, due_at=due.timestamp())
        elif declaration.interval is not None:
            self._scheduler.modify_job(job_id, next_run_time=due)

    def nudge(self, signal: str) -> list[str]:
        """Check, now rather than at the next tick, every ``every`` job that
        declared ``signal`` in its ``wake_on``.

        Called by ``scheduler/events_router.py`` on the runtime's loop when
        it reaches one of the :data:`SIGNALS` — a turn finishing, the network
        or sign-in coming back. It only posts to the scheduler's loop, so it
        returns at once. The check still decides: a job that is not due, or
        whose condition fails, does nothing. Cron and interval jobs mean a
        time and are left alone. Returns the ids to be checked; empty when not
        running, or when the same signal within :data:`NUDGE_MIN_INTERVAL`
        already covered this — each signal is debounced on its own.
        """
        if signal not in SIGNALS:
            raise ValueError(f"Unknown scheduler signal {signal!r}; choose from {sorted(SIGNALS)}")
        now_mono = time.monotonic()
        with self._lock:
            session = self._session
            if session is None or not session.thread.is_alive():
                return []
            last = self._last_nudge.get(signal)
            if last is not None and now_mono - last < NUDGE_MIN_INTERVAL.total_seconds():
                return []
            self._last_nudge[signal] = now_mono
        nudged = sorted(
            job_id
            for job_id, spec in _declared()
            if spec.every is not None and signal in spec.every.wake_on
        )
        if nudged:
            session.post(session.request_check, set(nudged))
            logger.debug("scheduler_nudged", signal=signal, jobs=nudged)
        return nudged

    def prune_orphans(self) -> list[str]:
        removed: list[str] = []
        for job in self._scheduler.get_jobs():
            if job.id in shared._registry:
                continue
            logger.error("scheduler_job_orphaned", job_id=job.id)
            self._scheduler.remove_job(job.id)
            removed.append(job.id)
        if shared._state_store is not None:
            # An outcome row for an id nobody declares would otherwise hand a
            # later job reusing that id a success watermark it never earned.
            for job_id in shared._state_store.remove_except(registered_ids()):
                logger.info("scheduler_job_state_removed", job_id=job_id)
        return removed

    def shutdown(self, *, wait: bool = True) -> None:
        """Stop the scheduler's loop. A job that is awaiting is cancelled with
        it. One stuck in a blocking call is not waited for: its daemon thread
        is left to finish or to die with the process, and is carried as stuck
        so a restart in this process never starts that job beside it.

        It waits (a few seconds at most) for the loop to close, so the runtime
        calls it from a worker thread, never on its event loop."""
        self._disarm_watchdog()
        with self._lock:
            # Under the lock the watchdog's starts take: a look already under
            # way on the runtime's loop cannot start a session after this.
            self._wanted = False
            session = self._session
            self._session = None
        if session is not None:
            run = session.current
            session.request_stop()
            if session.thread is not threading.current_thread():
                # A loop that answers is closing: give a cancelled job time to
                # unwind. One that does not is frozen by a blocking job, and
                # waiting for it would only hold up whoever is shutting down.
                if session.closing.wait(timeout=1.0):
                    session.thread.join(timeout=CANCEL_GRACE_SECONDS + 1.0 if wait else 0.5)
            left_running = None
            if session.thread.is_alive():
                left_running = run.job_id if run is not None else None
                with self._lock:
                    self._stuck.append(session)
            logger.info("scheduler_stopped", left_running=left_running)
        if shared._active is self:
            shared._active = None

    def _refuse_if_another_is_active(self) -> None:
        if shared._active is not None and shared._active is not self:
            raise RuntimeError(
                "Another AppScheduler is running; the runtime owns exactly one "
                "(use local_runtime.scheduler.scheduler)"
            )


def _metrics_delivery() -> str:
    """Where metric samples are handed to the sink, for the start-up log."""
    if isinstance(shared._metrics, _NoMetrics):
        return "none"
    return "runtime_loop" if isinstance(shared._metrics, _OnLoopMetrics) else "scheduler_thread"


def _host_zone() -> tuple[tzinfo, str]:
    """The host's own timezone, and how it was found.

    Normally ``tzlocal``'s (what APScheduler itself would use): a real zone,
    so a cron time follows DST. ``tzlocal`` raises on a host whose zone it
    cannot work out (conflicting zone files, a ``TZ`` it does not know, some
    Windows zones); the scheduler must still start, so it then runs at the
    host's current UTC offset, and says so.
    That fallback does not follow DST: off by an hour for part of the year,
    which is better than no maintenance at all."""
    try:
        import tzlocal

        return tzlocal.get_localzone(), "host"
    except Exception as exc:
        fallback = datetime.now().astimezone().tzinfo or UTC
        logger.warning(
            "scheduler_timezone_unresolved",
            error=str(exc),
            error_type=type(exc).__name__,
            fallback=str(fallback),
        )
        return fallback, "host_offset"


def _known_zone(name: str | None) -> str | None:
    """``name`` if it is a zone this machine knows, else ``None`` (host zone),
    with a warning for a name that was set but is unusable."""
    if not name or not name.strip():
        return None
    try:
        return ZoneInfo(name.strip()).key
    except (ZoneInfoNotFoundError, ValueError):
        logger.warning("scheduler_timezone_unknown", timezone=name, fallback="host")
        return None
