""":class:`AppScheduler`'s stuck runs, timeouts and the watchdog."""

from __future__ import annotations

import time

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import (
    DEFAULT_CHECK_EVERY,
    MAX_REVIVE_BACKOFF_SECONDS,
    MAX_STUCK_RUNS,
    METRIC_JOB_E2E_MS,
    METRIC_JOB_RUNS,
    REVIVE_BACKOFF_SECONDS,
    WATCHDOG_INTERVAL_SECONDS,
    WATCHDOG_MARGIN_SECONDS,
)
from local_runtime.scheduler.contracts import _Run
from local_runtime.scheduler.log import scheduler_logger
from local_runtime.scheduler.runner import _declared, _record_failure
from local_runtime.scheduler.scheduler_base import AppSchedulerBase
from local_runtime.scheduler.session import _Session

logger = scheduler_logger(__name__)


class AppSchedulerWatchdog(AppSchedulerBase):
    """Runs nobody could stop: timeouts, the stall, and the watchdog that
    replaces a frozen or dead session."""

    # ── stuck runs ───────────────────────────────────────────────────────

    def _tick_seconds(self) -> float:
        checks = [
            spec.every.check_every.total_seconds()
            for _, spec in _declared()
            if spec.every is not None
        ]
        return min(checks) if checks else DEFAULT_CHECK_EVERY.total_seconds()

    def _stuck_job_ids(self) -> list[str]:
        """Jobs with a run nobody could stop: on a frozen session's loop, or
        a task that ignored its cancellation."""
        with self._lock:
            self._stuck = [s for s in self._stuck if s.thread.is_alive()]
            sessions = list(self._stuck)
            current = self._session
        ids = [s.current.job_id for s in sessions if s.current is not None]
        if current is not None:
            ids += [run.job_id for run in current.abandoned]
        return ids

    def _update_stall(self) -> None:
        stuck = self._stuck_job_ids()
        stalled = len(stuck) >= MAX_STUCK_RUNS
        if stalled and not self._stalled:
            logger.error("scheduler_stalled", stuck_jobs=stuck, max_stuck_runs=MAX_STUCK_RUNS)
        elif self._stalled and not stalled:
            logger.info("scheduler_resumed", stuck_jobs=stuck)
        self._stalled = stalled

    def _record_timeout(self, run: _Run, elapsed: float, *, log: bool = True) -> None:
        """Record an abandoned run as failed. On the scheduler's loop."""
        if log:
            logger.error(
                "scheduler_job_timed_out",
                job_id=run.job_id,
                timeout_seconds=run.timeout.total_seconds(),
                elapsed_seconds=round(elapsed, 3),
            )
        self._record_unsettled(
            run, elapsed, error=f"JobTimeoutError: exceeded {run.timeout.total_seconds():g}s"
        )

    def _record_cancelled(self, run: _Run, elapsed: float) -> None:
        """Record as failed a run that ended with a cancellation the scheduler
        did not request. On the scheduler's loop. A failure like any other:
        it spends a retry and sets when the job may try again."""
        message = "cancelled from outside the scheduler"
        logger.warning(
            "scheduler_job_failed",
            job_id=run.job_id,
            attempts=1,
            error=message,
            error_type="CancelledError",
            elapsed_seconds=round(elapsed, 3),
        )
        self._record_unsettled(run, elapsed, error=f"CancelledError: {message}")

    def _record_unsettled(self, run: _Run, elapsed: float, *, error: str) -> None:
        """The failed-run metrics and state row for a run that could not
        record its own outcome (the caller has marked it abandoned)."""
        tags = {"job_id": run.job_id, "status": "failed"}
        try:
            shared._metrics.counter(METRIC_JOB_RUNS, 1, tags)
            shared._metrics.histogram(METRIC_JOB_E2E_MS, round(elapsed * 1000, 3), tags)
        except Exception as exc:
            logger.warning("scheduler_metrics_failed", job_id=run.job_id, error=str(exc))
        spec = shared._registry.get(run.job_id)
        if spec is not None:
            _record_failure(run.job_id, spec, attempts=1, error=error)

    def check_health(self) -> None:
        """The watchdog's look at the scheduler, every few seconds.

        A run past its time limit on a loop that no longer answers: the loop
        is frozen by a job in a blocking call. Abandon that session and start
        a fresh one. A frozen loop is observed (the beat it was posted went
        unanswered), never inferred from the clock: an overdue run on a loop
        that answers is only woken, and the loop cancels it.

        No session, or one whose thread has ended, while the scheduler is
        meant to be running: start one (:meth:`_revive`).

        Called by the watchdog, a timer on the runtime's loop; it does no I/O
        there. Safe to call from any thread."""
        with self._lock:
            session = self._session
            wanted = self._wanted
        if session is None or (session.thread.ident is not None and not session.thread.is_alive()):
            # No session, or one whose thread has ended, while the scheduler
            # is meant to be running: a start that failed after it was
            # reported, a loop that ended, a replacement that could not start.
            if wanted:
                self._revive(session)
            return
        if session.ready.is_set() and session.start_error is None:
            self._revivals = 0  # a session that started: the next death starts afresh
        # Asked at every look, so that when a run is overdue the answer is
        # already in: did the loop run the beat posted last time?
        answers = session.answers()
        run = session.current
        if run is None or run.cancel_requested:
            return
        now = time.monotonic()
        if now < run.deadline + WATCHDOG_MARGIN_SECONDS:
            return
        if answers:
            # Overdue, yet the loop is alive: it has not got to its own
            # deadline timer (the clock jumped while the machine slept, or the
            # loop is backing off after an error). Not frozen: wake it, and it
            # cancels the run itself, cleanly.
            session.post(session._wake_up)
            return
        # Never wait for the run's lock here: this is the runtime's loop, and
        # the run holds the lock across its SQLite writes. A held lock also
        # means the run is recording, so its loop is not frozen after all;
        # the next watchdog tick looks again.
        if not run.token.lock.acquire(blocking=False):
            return
        try:
            if run.token.finished:
                return  # settled just now: not a timeout
            run.token.abandoned = True
        finally:
            run.token.lock.release()
        logger.error(
            "scheduler_job_timed_out",
            job_id=run.job_id,
            timeout_seconds=run.timeout.total_seconds(),
            elapsed_seconds=round(now - run.started, 3),
            blocking=True,
        )
        # It ends when its blocking call returns; the wake-up posted with the
        # stop means it ends then, not a tick later.
        session.request_stop()
        with self._lock:
            if self._session is not session:
                return
            self._stuck.append(session)
            self._session = None
        # Never waited for here: this is the runtime's loop.
        try:
            self._start_session(
                grace_seconds=0.0,
                carried=[run],
                queued=dict(session.queue),
                unattended=True,
                only_if_wanted=True,
            )
        except Exception as exc:
            # There is no session now. The next look finds none and starts
            # one, which records this run's timeout as the replacement would.
            self._carried_over.append(run)
            logger.error(
                "scheduler_replacement_failed", error=str(exc), error_type=type(exc).__name__
            )

    def _revive(self, dead: _Session | None) -> None:
        """Start a session in place of one that died. Called by the watchdog,
        on the runtime's loop: it does no I/O here. Tried at once the first
        time, then further and further apart while sessions keep dying."""
        now = time.monotonic()
        if now < self._revive_after:
            return
        delay = min(REVIVE_BACKOFF_SECONDS * 2**self._revivals, MAX_REVIVE_BACKOFF_SECONDS)
        self._revive_after = now + delay
        self._revivals += 1
        error = dead.start_error if dead is not None else None
        logger.error(
            "scheduler_session_died",
            error=str(error) if error is not None else None,
            error_type=type(error).__name__ if error is not None else None,
            revivals=self._revivals,
            next_revival_in_seconds=delay,
        )
        with self._lock:
            if self._session is not dead:
                return  # someone else has replaced it already
        carried, self._carried_over = self._carried_over, []
        try:
            self._start_session(
                grace_seconds=0.0, carried=carried, queued={}, unattended=True, only_if_wanted=True
            )
        except Exception as exc:
            self._carried_over = carried + self._carried_over
            logger.error("scheduler_revival_failed", error=str(exc), error_type=type(exc).__name__)

    def _arm_watchdog(self) -> None:
        loop = shared._loop
        if loop is None:
            return  # no runtime loop to watch from; check_health() by hand
        self._watching = True

        def tick() -> None:
            if not self._watching:
                return
            try:
                self.check_health()
            except Exception:
                logger.exception("scheduler_watchdog_error")
            self._watchdog = loop.call_later(WATCHDOG_INTERVAL_SECONDS, tick)

        try:
            loop.call_soon_threadsafe(tick)
        except RuntimeError:
            self._watching = False

    def _disarm_watchdog(self) -> None:
        self._watching = False
        handle, self._watchdog = self._watchdog, None
        loop = shared._loop
        if handle is not None and loop is not None:
            try:
                loop.call_soon_threadsafe(handle.cancel)
            except RuntimeError:
                pass
