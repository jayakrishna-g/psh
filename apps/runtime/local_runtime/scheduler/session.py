"""``_Session``: one life of the scheduler's loop, on its own thread."""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import (
    CANCEL_GRACE_SECONDS,
    LOOP_ERROR_BACKOFF_SECONDS,
    MAX_LOOP_ERROR_BACKOFF_SECONDS,
    SCHEDULER_THREAD_NAME,
)
from local_runtime.scheduler.contracts import TaskSpec, _Run, _RunToken
from local_runtime.scheduler.log import route_this_thread, scheduler_logger
from local_runtime.scheduler.runner import (
    _budget_spent,
    _declared,
    _due_at,
    _on_hold,
    is_due,
    run_if_due,
    run_registered,
)

if TYPE_CHECKING:
    from local_runtime.scheduler.app_scheduler import AppScheduler

logger = scheduler_logger(__name__)


class _Session:
    """One life of the scheduler's loop: a thread, its asyncio loop, the
    APScheduler bound to it, the queue and the run in progress. A scheduler
    normally has one; a session whose loop a blocking job has frozen is
    abandoned and replaced by the next.

    Everything here runs on the session's own loop except what is marked
    thread-safe."""

    def __init__(
        self,
        owner: AppScheduler,
        aps: AsyncIOScheduler,
        *,
        grace_seconds: float,
        carried_timeouts: list[_Run],
        queued: dict[str, tuple[float, bool]],
    ) -> None:
        self.owner = owner
        self.aps = aps
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self._main, name=SCHEDULER_THREAD_NAME, daemon=True)
        #: Set once APScheduler is started and catch-up is done (or failed).
        self.ready = threading.Event()
        self.start_error: BaseException | None = None
        #: Set, under ``handoff``, when :meth:`AppScheduler.start` stopped
        #: waiting before this session was ready: nobody will read its
        #: outcome, so it reports that itself.
        self.unattended = False
        self.handoff = threading.Lock()
        self.stop_requested = threading.Event()
        #: Set when the loop has begun closing: proof it is not frozen.
        self.closing = threading.Event()
        #: job id -> (due at, whether the tick queued it: only the tick may
        #: run a job up to one tick early)
        self.queue: dict[str, tuple[float, bool]] = dict(queued)
        #: ids a nudge (or a late declaration) asked to have checked now
        self.checks: set[str] = set()
        self.current: _Run | None = None
        #: runs whose task ignored its cancellation and is still going
        self.abandoned: list[_Run] = []
        self._carried = carried_timeouts
        self._grace_seconds = grace_seconds
        self._grace_until = 0.0
        self._next_tick = 0.0
        self._wake: asyncio.Event | None = None
        #: The watchdog's liveness check: it posts a numbered beat to this
        #: loop and looks, next time, whether the loop ran it. Written by the
        #: watchdog (``beat_sent``) and by this loop (``beat_seen``).
        self.beat_sent = 0
        self.beat_seen = 0

    # ── thread-safe ──────────────────────────────────────────────────────

    def answers(self) -> bool:
        """Whether this loop has run the beat posted at the previous call;
        posts the next one if so. A loop frozen by a blocking job leaves its
        beat unanswered. Counted in beats, not seconds, so a clock that jumps
        (a laptop waking) cannot make a healthy loop look frozen. The first
        call can only say yes."""
        if self.beat_seen != self.beat_sent:
            return False
        self.beat_sent += 1
        self.post(self._beat, self.beat_sent)
        return True

    def post(self, callback: Callable[..., None], *args: Any) -> None:
        """Run ``callback`` on this session's loop, from any thread."""
        try:
            self.loop.call_soon_threadsafe(callback, *args)
        except RuntimeError:
            pass  # the loop is closed: the session has ended

    def request_stop(self) -> None:
        self.stop_requested.set()
        self.post(self._wake_up)

    # ── on the loop ──────────────────────────────────────────────────────

    def _beat(self, number: int) -> None:
        self.beat_seen = number

    def _main(self) -> None:
        route_this_thread()
        asyncio.set_event_loop(self.loop)
        try:
            self.loop.run_until_complete(self._serve())
        except BaseException:
            logger.exception("scheduler_loop_error")
        finally:
            self.ready.set()
            try:
                self.loop.run_until_complete(self.loop.shutdown_asyncgens())
            finally:
                self.loop.close()

    async def _serve(self) -> None:
        """The scheduler's loop: wait for a tick, a nudge, a firing or a run
        finishing; then check, reap and start the next run."""
        self._wake = asyncio.Event()
        now = time.monotonic()
        self._grace_until = now + self._grace_seconds
        self._next_tick = now  # check every jobs at once; they run after the grace
        try:
            self.aps.start()  # binds to this running loop
            self.owner._on_session_started(self, self._carried)
        except BaseException as exc:
            self.start_error = exc
            if self._mark_ready():
                self.owner._report_unattended_start(exc)
            await self._close()
            return
        if self._mark_ready():
            self.owner._report_unattended_start(None)
        failures = 0
        while not self.stop_requested.is_set():
            try:
                self._reap()
                requested, self.checks = self.checks, set()
                if time.monotonic() >= self._next_tick:
                    self._check_every_jobs()  # the tick: every job
                    self._next_tick = time.monotonic() + self.owner._tick_seconds()
                    # APScheduler sleeps until its next firing in one timer,
                    # which may not count time the machine slept. Waking it
                    # each tick bounds a slept-through cron firing to one
                    # tick late.
                    if self.aps.running:
                        self.aps.wakeup()
                elif requested:
                    self._check_every_jobs(requested)  # a nudge: only who asked
                self._start_next()
                failures = 0
            except Exception:
                failures += 1
                logger.exception("scheduler_loop_error", consecutive=failures)
            timeout = self._wait_seconds()
            if failures and not self.stop_requested.is_set():
                # The pass may have raised before it moved the next tick on,
                # which leaves nothing to wait for: back off rather than spin.
                # A pending wake-up would only repeat the failure, so it is
                # dropped; a stop sets the event after this and still gets in.
                backoff = LOOP_ERROR_BACKOFF_SECONDS * 2 ** min(failures - 1, 10)
                timeout = max(timeout, min(backoff, MAX_LOOP_ERROR_BACKOFF_SECONDS))
                self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), timeout)
            except TimeoutError:
                pass
            self._wake.clear()
        await self._close()

    async def _close(self) -> None:
        """Stop firing and cancel the run in progress: an awaiting job ends
        here, cleanly, rather than outliving the scheduler."""
        self.closing.set()
        run = self.current
        if run is not None and not run.task.done():
            run.task.cancel()
            await asyncio.wait({run.task}, timeout=CANCEL_GRACE_SECONDS)
        if self.aps.running:
            try:
                self.aps.shutdown(wait=False)
                await asyncio.sleep(0)  # its shutdown is posted to this loop
            except Exception as exc:
                logger.warning("scheduler_shutdown_error", error=str(exc))

    def _mark_ready(self) -> bool:
        """Signal that the start is over (ready, or failed); whether
        :meth:`AppScheduler.start` had already stopped waiting for it."""
        with self.handoff:
            self.ready.set()
            return self.unattended

    def _wake_up(self) -> None:
        if self._wake is not None:
            self._wake.set()

    def enqueue(self, job_id: str, *, due_at: float, early: bool = False) -> None:
        """Queue a run. A job already queued or running folds this in: one
        run covers every firing since the last one started (``coalesce``)."""
        if self.stop_requested.is_set():
            return
        if job_id in self.queue or (self.current is not None and self.current.job_id == job_id):
            return
        self.queue[job_id] = (due_at, early)
        self._wake_up()

    def request_check(self, job_ids: set[str]) -> None:
        self.checks |= job_ids
        self._wake_up()

    def _wait_seconds(self) -> float:
        now = time.monotonic()
        deadlines = [self._next_tick]
        run = self.current
        if run is not None:
            deadlines.append(run.cancel_by if run.cancel_requested else run.deadline)
        elif self.queue and now < self._grace_until:
            deadlines.append(self._grace_until)
        if self.abandoned or self.owner._stuck:
            deadlines.append(now + 1.0)  # notice a stuck run ending
        return max(0.0, min(deadlines) - now)

    def _check_every_jobs(self, only: set[str] | None = None) -> None:
        """Queue each ``every`` job (or each of ``only``) that is due, from one
        read of the state table. On the tick, a due time less than one tick
        away counts: otherwise the run would land a tick after it, and a daily
        job would slip a tick later every day. A nudge (``only``) gets no such
        tolerance, so a signal never runs a job early or cuts a failed job's
        ``retry_at`` short. The run itself re-checks, and evaluates ``when``."""
        store = shared._state_store
        every = {
            job_id: spec
            for job_id, spec in _declared()
            if spec.every is not None and (only is None or job_id in only)
        }
        if store is None or not every:
            return
        try:
            states = {state.job_id: state for state in store.all()}
        except Exception as exc:
            logger.warning("scheduler_job_state_unavailable", error=str(exc))
            return
        early = only is None
        tolerance = self.owner._tick_seconds() if early else 0
        horizon = datetime.now(UTC) + timedelta(seconds=tolerance)
        for job_id, spec in every.items():
            assert spec.every is not None
            state = states.get(job_id)
            try:
                if _on_hold(job_id, horizon):
                    continue
                if is_due(spec.every, state, horizon) or (
                    spec.watermark is not None and _budget_spent(state)
                ):
                    # A spent budget with a watermark is checked each tick for
                    # new input; the run reads the watermark and decides.
                    self.enqueue(job_id, due_at=_due_at(spec.every, state), early=early)
            except Exception as exc:
                # One job whose row cannot be judged must not cost the others
                # their check, or fail the whole pass.
                logger.warning(
                    "scheduler_job_check_failed",
                    job_id=job_id,
                    error=str(exc),
                    error_type=type(exc).__name__,
                )

    def _start_next(self) -> None:
        """Start the most overdue queued job as a task, unless a run is in
        progress, the startup grace has not passed, or the scheduler is
        stalled on stuck runs."""
        now = time.monotonic()
        if self.stop_requested.is_set() or self.current is not None or self.owner._stalled:
            return
        if not self.queue or now < self._grace_until:
            return
        stuck = set(self.owner._stuck_job_ids())
        for job_id in sorted(self.queue, key=lambda queued: self.queue[queued][0]):
            if job_id in stuck:
                continue  # its abandoned run is still going; never two at once
            _, early = self.queue.pop(job_id)
            spec = shared._registry.get(job_id)
            if spec is None:
                continue
            token = _RunToken()
            task = self.loop.create_task(
                self._run(job_id, spec, token, early), name=f"{SCHEDULER_THREAD_NAME}-job:{job_id}"
            )
            task.add_done_callback(lambda _task: self._wake_up())
            self.current = _Run(
                job_id=job_id,
                token=token,
                task=task,
                started=now,
                deadline=now + spec.timeout.total_seconds(),
                timeout=spec.timeout,
            )
            return

    async def _run(self, job_id: str, spec: TaskSpec, token: _RunToken, early: bool) -> None:
        """One run, as a task on this loop."""
        shared._this_run.set(token)  # a task has its own context
        try:
            if spec.every is not None:
                tolerance = timedelta(seconds=self.owner._tick_seconds() if early else 0)
                await run_if_due(job_id, early=tolerance)
            else:
                await run_registered(job_id)
        except asyncio.CancelledError:
            # A time limit or shutdown: whoever cancelled it records why. A
            # cancellation nobody here asked for is recorded by _reap.
            raise
        except BaseException:
            # Logged and recorded by run_registered. BaseException, because
            # asyncio lets SystemExit and KeyboardInterrupt through a task and
            # out of the loop: one job calling sys.exit() would end the
            # scheduler's thread, silently, for the rest of the session.
            pass
        with token.lock:
            token.finished = True  # also for runs that recorded nothing (not due)

    def _reap(self) -> None:
        """Clear a finished run; cancel one past its deadline; abandon one
        that does not unwind; track whether stuck runs have stalled the
        scheduler."""
        now = time.monotonic()
        run = self.current
        if run is not None:
            if run.task.done():
                self.current = None
                if not run.task.cancelled():
                    run.task.exception()  # retrieved, so asyncio does not warn
                if run.cancel_requested:
                    if self._abandon(run):
                        self.owner._record_timeout(run, now - run.started)
                elif not self.stop_requested.is_set() and self._abandon(run):
                    # It ended without settling and nobody here cancelled it:
                    # a CancelledError from outside the scheduler (a cancelled
                    # ctx.on_runtime call, an awaited task that was cancelled).
                    # Left unrecorded, the row still says "due" and the job
                    # runs again at every check, with no trace anywhere.
                    self.owner._record_cancelled(run, now - run.started)
            elif not run.cancel_requested and now >= run.deadline:
                # An awaiting job stops here. (A blocking one never lets this
                # line run: the watchdog deals with it.)
                run.cancel_requested = True
                run.cancel_by = now + CANCEL_GRACE_SECONDS
                run.task.cancel()
            elif run.cancel_requested and now >= run.cancel_by:
                # It swallowed its cancellation, or is slow to unwind.
                self.current = None
                if self._abandon(run):
                    self.owner._record_timeout(run, now - run.started)
                    self.abandoned.append(run)
        self.abandoned = [r for r in self.abandoned if not r.task.done()]
        self.owner._update_stall()

    @staticmethod
    def _abandon(run: _Run) -> bool:
        """Mark ``run`` abandoned unless it settled first; whether it was."""
        with run.token.lock:
            if run.token.finished:
                return False  # settled just now: not a timeout
            run.token.abandoned = True
            return True
