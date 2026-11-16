"""Running one declared job: claiming it, retries, ``when`` checks,
watermarks and recording the outcome. Shared by the scheduler's sessions and
direct :func:`run_registered` / :func:`run_if_due` calls.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from tenacity import (
    AsyncRetrying,
    RetryCallState,
    retry_if_exception_type,
    stop_after_attempt,
    stop_any,
    wait_exponential,
)
from tenacity.stop import stop_base

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import (
    CLOCK_SKEW_TOLERANCE,
    METRIC_JOB_E2E_MS,
    METRIC_JOB_RUNS,
    SLOW_CONDITION_SECONDS,
)
from local_runtime.scheduler.contracts import (
    EveryPolicy,
    RetryableTaskError,
    TaskSpec,
    WhenFunc,
    _RunAbandoned,
)
from local_runtime.scheduler.job_context import JobContext
from local_runtime.scheduler.job_state import DEFAULT_RETRY_BUDGET, STATUS_FAILED, JobState
from local_runtime.scheduler.log import scheduler_logger
from local_runtime.scheduler.params import _CONTEXT, _parameter_plan, _unsupported_provider

logger = scheduler_logger(__name__)


def _declared() -> tuple[tuple[str, TaskSpec], ...]:
    """The declared jobs as a snapshot: safe to iterate while a module
    imported late adds one from another thread."""
    with shared._registry_lock:
        return tuple(shared._registry.items())


def registered_ids() -> frozenset[str]:
    return frozenset(job_id for job_id, _ in _declared())


def _claim(job_id: str) -> bool:
    """Take the job for one run; ``False`` if a run already holds it."""
    with shared._running_lock:
        if job_id in shared._running:
            return False
        shared._running.add(job_id)
        return True


def _release(job_id: str) -> None:
    with shared._running_lock:
        shared._running.discard(job_id)


def _retrying_kwargs(job_id: str, spec: TaskSpec) -> dict[str, Any]:
    def before_sleep(retry_state: Any) -> None:
        logger.info(
            "scheduler_job_retry",
            job_id=job_id,
            attempt=retry_state.attempt_number,
            max_attempts=spec.max_attempts,
            wait_seconds=round(getattr(retry_state.next_action, "sleep", 0.0), 3),
        )

    def before(retry_state: Any) -> None:
        if _abandoned():
            raise _RunAbandoned(job_id)

    class _StopIfAbandoned(stop_base):
        def __call__(self, retry_state: RetryCallState) -> bool:
            return _abandoned()

    return {
        "retry": retry_if_exception_type(RetryableTaskError),
        "stop": stop_any(stop_after_attempt(spec.max_attempts), _StopIfAbandoned()),
        "before": before,
        "wait": wait_exponential(
            multiplier=1, min=spec.retry_min_wait, max=spec.retry_max_wait
        ),
        "before_sleep": before_sleep,
        # The caller wants the task's own exception, not RetryError wrapping it.
        "reraise": True,
    }


def _lookup(job_id: str) -> TaskSpec:
    spec = shared._registry.get(job_id)
    if spec is None:
        # A renamed id, or a task module that no longer imports. Loud,
        # because it fires on every schedule.
        logger.error("scheduler_job_not_registered", job_id=job_id)
        raise LookupError(f"No task registered for scheduled job id {job_id!r}")
    return spec


async def run_registered(job_id: str) -> None:
    """Run a declared job now, on the calling task, with its retry policy and
    bookkeeping. The scheduler awaits it on its own loop; awaiting it directly
    (a test, a one-off) runs the job once on the caller's loop.

    One run of a job at a time, whoever starts it: if the job is already
    running (a scheduled run, a retry wait, another direct call) this logs
    ``scheduler_job_skipped`` and returns without running it.

    A failure is logged and recorded, then re-raised to the caller. Being
    cancelled (a time limit, shutdown) records nothing here: whoever
    cancelled the run records why.

    The bookkeeping is synchronous SQLite on the calling thread, and so is
    a plain-function job. Never await this on the runtime's loop, which
    serves chats: a contended ``scheduler-jobs.db`` would hold it for up to
    the 5 s lock timeout. Run it in a worker thread (``asyncio.to_thread``
    with ``asyncio.run``) or let the scheduler run it.
    """
    _lookup(job_id)
    if not _claim(job_id):
        logger.info("scheduler_job_skipped", job_id=job_id, reason="already_running")
        return
    try:
        await _run_claimed(job_id)
    finally:
        _release(job_id)


async def _run_claimed(job_id: str) -> None:
    """:func:`run_registered`, for a caller that already holds the job."""
    spec = _lookup(job_id)
    store = shared._state_store
    budget = spec.every.retry_budget if spec.every is not None else DEFAULT_RETRY_BUDGET
    watermark = await _read_watermark(job_id, spec)
    if watermark is not None and store is not None:
        previous = _bookkeep(job_id, store.get, job_id)
        if previous is not None and previous.last_success_watermark == watermark:

            def unchanged() -> None:
                logger.info(
                    "scheduler_job_skipped", job_id=job_id, reason="unchanged", watermark=watermark
                )
                _record_outcome(
                    job_id,
                    spec,
                    spec.every.period if spec.every is not None else None,
                    store.record_unchanged,
                    job_id,
                    watermark=watermark,
                    retry_budget=budget,
                )
                _count(job_id, "unchanged")

            _settle(unchanged)
            return
    if _abandoned():
        # Timed out before the work began (a slow watermark): never start it.
        # The scheduler has recorded the timeout and will retry the job.
        return
    started = time.monotonic()
    logger.info("scheduler_job_started", job_id=job_id, max_attempts=spec.max_attempts)
    _count(job_id, "started")
    retryer = AsyncRetrying(**_retrying_kwargs(job_id, spec))
    try:
        # Resolved before record_started, so a JobContext's ``previous`` is
        # the last run, not this one; and once per firing, not per attempt.
        task = functools.partial(spec.func, **await _resolve_arguments(job_id, spec.func))

        async def call() -> None:
            result = task()
            if inspect.isawaitable(result):
                await result

        if store is not None:
            _bookkeep(
                job_id, store.record_started, job_id, watermark=watermark, retry_budget=budget
            )
        await retryer(call)
    except asyncio.CancelledError:
        raise
    except BaseException as exc:
        # Not only Exception: a job that calls sys.exit() raises SystemExit,
        # which is a failed run like any other and is recorded as one.
        if _abandoned():
            raise  # the scheduler already recorded this run as timed out
        _settle(functools.partial(_failed, job_id, spec, exc, _attempts(retryer), started))
        raise

    def succeeded() -> None:
        logger.info(
            "scheduler_job_finished",
            job_id=job_id,
            attempts=_attempts(retryer),
            elapsed_seconds=round(time.monotonic() - started, 3),
        )
        _count(job_id, "succeeded", elapsed_ms=(time.monotonic() - started) * 1000)
        if store is not None:
            _record_outcome(
                job_id,
                spec,
                spec.every.period if spec.every is not None else None,
                store.record_succeeded,
                job_id,
                attempts=_attempts(retryer),
                watermark=watermark,
                retry_budget=budget,
            )

    if not _settle(succeeded):
        logger.info(
            "scheduler_job_finished_after_timeout",
            job_id=job_id,
            elapsed_seconds=round(time.monotonic() - started, 3),
        )


def _failed(
    job_id: str, spec: TaskSpec, exc: BaseException, attempts: int, started: float
) -> None:
    logger.warning(
        "scheduler_job_failed",
        job_id=job_id,
        attempts=attempts,
        error=str(exc),
        error_type=type(exc).__name__,
        elapsed_seconds=round(time.monotonic() - started, 3),
    )
    _count(job_id, "failed", elapsed_ms=(time.monotonic() - started) * 1000)
    _record_failure(job_id, spec, attempts=attempts, error=f"{type(exc).__name__}: {exc}")


def _settle(record: Callable[[], None]) -> bool:
    """Record a run's outcome unless the scheduler has abandoned it, and mark
    the run finished in the same step, so a timeout can never land between
    the two and overwrite it. Returns whether the outcome was recorded."""
    token = shared._this_run.get()
    if token is None:
        record()
        return True
    with token.lock:
        if token.abandoned:
            return False
        record()
        token.finished = True
        return True


def _record_failure(job_id: str, spec: TaskSpec, *, attempts: int, error: str) -> None:
    """Record a failed run and, for an ``every`` job, when to retry it."""
    store = shared._state_store
    if store is None:
        return
    budget = spec.every.retry_budget if spec.every is not None else DEFAULT_RETRY_BUDGET
    retry_at = datetime.now(UTC) + spec.every.retry_after if spec.every is not None else None
    remaining = _record_outcome(
        job_id,
        spec,
        spec.every.retry_after if spec.every is not None else None,
        store.record_failed,
        job_id,
        attempts=attempts,
        error=error,
        retry_at=retry_at,
        retry_budget=budget,
    )
    if remaining == 0:
        # Codex's SkippedRetryExhausted, softened: an every job waits out its
        # period (or new input), a calendar job its next firing.
        logger.warning(
            "scheduler_job_retry_exhausted",
            job_id=job_id,
            retry_budget=budget,
            falls_back_to="period" if spec.every is not None else "schedule",
        )


def _count(job_id: str, status: str, *, elapsed_ms: float | None = None) -> None:
    """One run counter, and the run's duration when it finished. A broken
    sink is logged and ignored: metrics never fail a job."""
    if _abandoned():
        return
    tags = {"job_id": job_id, "status": status}
    try:
        shared._metrics.counter(METRIC_JOB_RUNS, 1, tags)
        if elapsed_ms is not None:
            shared._metrics.histogram(METRIC_JOB_E2E_MS, round(elapsed_ms, 3), tags)
    except Exception as exc:
        logger.warning("scheduler_metrics_failed", job_id=job_id, error=str(exc))


async def run_if_due(job_id: str, *, early: timedelta = timedelta(0)) -> None:
    """Run an ``every`` job if :func:`is_due` says so (counting a due time
    up to ``early`` away as due) and its ``when`` condition holds. Most calls
    return without doing anything.
    """
    spec = _lookup(job_id)
    if spec.every is None:
        raise LookupError(f"Scheduled job {job_id!r} is not an 'every' job")
    store = shared._state_store
    if store is None:
        # "Due" is measured against the state table; with none configured
        # there is nothing to measure against, so nothing is due.
        return
    if not _claim(job_id):
        return
    try:
        if _on_hold(job_id, datetime.now(UTC) + early):
            return
        try:
            state = store.get(job_id)
        except Exception as exc:
            # Not "never ran": a row that cannot be read says nothing about
            # when the job last ran, and a job that finished a moment ago
            # must not run again because the file was briefly locked. Not
            # now; a later check reads it.
            logger.warning("scheduler_job_state_unavailable", job_id=job_id, error=str(exc))
            return
        if not is_due(spec.every, state, datetime.now(UTC) + early):
            if not await _input_changed_since_exhausted(job_id, spec, state):
                return
            logger.info("scheduler_job_retry_budget_reset", job_id=job_id, reason="input_changed")
        if spec.every.when is not None and not await _check_when(job_id, spec.every.when):
            return
        await _run_claimed(job_id)
    finally:
        _release(job_id)


def is_due(policy: EveryPolicy, state: JobState | None, now: datetime) -> bool:
    """An ``every`` job is due once ``period`` has passed since it last
    finished. After a failure it is due again at ``retry_at`` while retries
    remain; with the budget spent it waits out the full ``period`` (the run
    that follows gets a fresh budget). A job that has never finished is due,
    and a skip for unchanged input counts as a finish."""
    if state is None or state.last_finished_at is None:
        return True
    if state.last_finished_at - now > CLOCK_SKEW_TOLERANCE:
        # The clock was set back, or the row was edited: measured from a
        # finish that has not happened yet, the job would not run for as
        # long as the error is big. It runs, and records a real time.
        return True
    if state.last_status != STATUS_FAILED:
        return now - state.last_finished_at >= policy.period
    if _budget_spent(state):
        return now - state.last_finished_at >= policy.period
    retry_at = state.retry_at or state.last_finished_at + policy.retry_after
    return now >= retry_at


def _budget_spent(state: JobState | None) -> bool:
    return (
        state is not None
        and state.last_status == STATUS_FAILED
        and state.retry_remaining is not None
        and state.retry_remaining <= 0
    )


def _due_at(policy: EveryPolicy, state: JobState | None) -> float:
    """When the job fell due, as a timestamp: the queue runs the most
    overdue first, and a job that never ran first of all."""
    if state is None or state.last_finished_at is None:
        return 0.0
    if state.last_status == STATUS_FAILED and not _budget_spent(state):
        return (state.retry_at or state.last_finished_at + policy.retry_after).timestamp()
    return (state.last_finished_at + policy.period).timestamp()


async def _input_changed_since_exhausted(
    job_id: str, spec: TaskSpec, state: JobState | None
) -> bool:
    """Codex's reset: a job whose retries are spent may run again at once when
    its input has moved since the failed run — new input earns a new budget."""
    if spec.watermark is None or not _budget_spent(state):
        return False
    assert state is not None
    watermark = await _read_watermark(job_id, spec)
    return watermark is not None and watermark != state.input_watermark


async def _check_when(job_id: str, when: WhenFunc) -> bool:
    """Evaluate an ``every`` job's precondition. It runs on the scheduler's
    loop, usually reading live runtime state from another thread, and holds
    up the queue while it does, so a slow one is logged by job id. One that
    raises counts as "not now": it is a gate, and a broken gate stays shut.
    """
    started = time.monotonic()
    try:
        result = when(**await _resolve_arguments(job_id, when))
        if inspect.isawaitable(result):
            result = await result
    except Exception as exc:
        logger.warning(
            "scheduler_job_condition_failed",
            job_id=job_id,
            error=str(exc),
            error_type=type(exc).__name__,
        )
        return False
    finally:
        elapsed = time.monotonic() - started
        if elapsed > SLOW_CONDITION_SECONDS:
            logger.warning(
                "scheduler_job_condition_slow",
                job_id=job_id,
                elapsed_ms=round(elapsed * 1000, 1),
                limit_ms=round(SLOW_CONDITION_SECONDS * 1000),
            )
    return bool(result)


async def _read_watermark(job_id: str, spec: TaskSpec) -> str | None:
    """The task's input version as text, or ``None`` to run regardless.
    A watermark that cannot be read runs the job: skipping is an
    optimisation, and a declared job is by definition safe to run on schedule.
    """
    if spec.watermark is None:
        return None
    try:
        value = spec.watermark(**await _resolve_arguments(job_id, spec.watermark))
        if inspect.isawaitable(value):
            value = await value
    except Exception as exc:
        logger.warning(
            "scheduler_job_watermark_failed",
            job_id=job_id,
            error=str(exc),
            error_type=type(exc).__name__,
        )
        return None
    return None if value is None else str(value)


async def _resolve_arguments(job_id: str, func: Callable[..., Any]) -> dict[str, Any]:
    """The keyword arguments ``func`` declared: services from its ``Depends``
    providers (through the overrides, like event handlers) and a
    :class:`JobContext`. Empty for the common zero-argument job."""
    plan = shared._plans.get(func)
    if plan is None:
        plan = shared._plans[func] = _parameter_plan(job_id, func, what="scheduled tasks")
    arguments: dict[str, Any] = {}
    for name, entry in plan.items():
        if entry is _CONTEXT:
            store = shared._state_store
            previous = _bookkeep(job_id, store.get, job_id) if store is not None else None
            arguments[name] = JobContext(job_id=job_id, previous=previous)
            continue
        provider = shared._dependency_overrides.get(entry.dependency, entry.dependency)
        # Overrides are wired at runtime, so check what is actually called.
        if reason := _unsupported_provider(provider):
            raise TypeError(f"Job {job_id!r}: provider for {name!r} {reason}")
        value = provider()
        arguments[name] = await value if inspect.isawaitable(value) else value
    return arguments


def _bookkeep(job_id: str, call: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """One job-state read or write, made where the run is: on the scheduler's
    loop, which only the scheduler waits on. A failed one never fails the job:
    the worst it costs is a firing that redoes unchanged work. Nothing is
    written for a run the scheduler has abandoned."""
    return _try_bookkeep(job_id, call, *args, **kwargs)[1]


def _try_bookkeep(
    job_id: str, call: Callable[..., Any], *args: Any, **kwargs: Any
) -> tuple[bool, Any]:
    """:func:`_bookkeep`, also saying whether the read or write went through
    (a run the scheduler abandoned writes nothing, which is not a failure)."""
    token = shared._this_run.get()
    try:
        if token is None:
            return True, call(*args, **kwargs)
        with token.lock:
            if token.abandoned:
                return True, None
            return True, call(*args, **kwargs)
    except Exception as exc:
        logger.warning("scheduler_job_state_unavailable", job_id=job_id, error=str(exc))
        return False, None


def _record_outcome(
    job_id: str,
    spec: TaskSpec,
    wait: timedelta | None,
    call: Callable[..., Any],
    *args: Any,
    **kwargs: Any,
) -> Any:
    """Write a finished run's outcome. If the write fails, an ``every`` job
    is held in memory for ``wait`` (its period after a success, its
    ``retry_after`` after a failure): the table still says it is due, and
    without the hold it would run again at every check."""
    written, value = _try_bookkeep(job_id, call, *args, **kwargs)
    if spec.every is None or wait is None:
        return value
    if written:
        shared._holds.pop(job_id, None)
    else:
        until = datetime.now(UTC) + wait
        shared._holds[job_id] = until
        logger.warning(
            "scheduler_job_outcome_unrecorded", job_id=job_id, held_until=until.isoformat()
        )
    return value


def _on_hold(job_id: str, now: datetime) -> bool:
    until = shared._holds.get(job_id)
    return until is not None and now < until


def _abandoned() -> bool:
    token = shared._this_run.get()
    return token is not None and token.abandoned


def _attempts(retryer: Any) -> int:
    return int(retryer.statistics.get("attempt_number", 1))


async def _enqueue_firing(job_id: str) -> None:
    """What APScheduler runs when a cron or interval job fires: queue it. A
    coroutine, so APScheduler runs it as a task on the scheduler's loop
    rather than in an executor's thread; the scheduler runs the job in turn."""
    owner = shared._active
    session = owner._session if owner is not None else None
    if session is None or session.loop is not asyncio.get_running_loop():
        logger.warning("scheduler_firing_without_scheduler", job_id=job_id)
        return
    session.enqueue(job_id, due_at=time.time())
