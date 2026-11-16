""":class:`AppScheduler`'s job declarations."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from datetime import UTC, timedelta
from typing import Any

from apscheduler.triggers.cron import CronTrigger

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import (
    DEFAULT_CHECK_EVERY,
    DEFAULT_JOB_TIMEOUT,
    DEFAULT_MISFIRE_GRACE_TIME,
    MAX_DEFAULT_RETRY_AFTER,
    SIGNALS,
    TURN_FINISHED,
)
from local_runtime.scheduler.contracts import (
    EveryPolicy,
    F,
    TaskRegistrationError,
    TaskSpec,
    WatermarkFunc,
    WhenFunc,
    _Declaration,
)
from local_runtime.scheduler.job_state import DEFAULT_RETRY_BUDGET
from local_runtime.scheduler.log import scheduler_logger
from local_runtime.scheduler.params import _declare_parameters
from local_runtime.scheduler.runner import _enqueue_firing
from local_runtime.scheduler.scheduler_base import AppSchedulerBase

logger = scheduler_logger(__name__)


class AppSchedulerDeclarations(AppSchedulerBase):
    """Declaring jobs: the ``cron``, ``interval`` and ``every`` decorators."""

    # ── declaration ──────────────────────────────────────────────────────

    def cron(
        self,
        *,
        id: str,
        year: int | str | None = None,
        month: int | str | None = None,
        day: int | str | None = None,
        week: int | str | None = None,
        day_of_week: int | str | None = None,
        hour: int | str | None = None,
        minute: int | str | None = None,
        second: int | str | None = None,
        max_attempts: int = 1,
        retry_min_wait: float = 1.0,
        retry_max_wait: float = 30.0,
        misfire_grace_time: int | None = DEFAULT_MISFIRE_GRACE_TIME,
        watermark: WatermarkFunc | None = None,
        timeout: timedelta = DEFAULT_JOB_TIMEOUT,
    ) -> Callable[[F], F]:
        """Declare a job on a calendar schedule. Fields follow cron semantics;
        anything left out means "every".

        Times are in the runtime's timezone: the one :meth:`configure` is
        given (the user's, else the host's). A job cannot name its own. There
        is one answer to "what time is it for this user", and a job that
        disagreed with the rest of the runtime would only be wrong.

        ``misfire_grace_time`` bounds, in seconds, how late a firing may still
        run; the default is no bound. ``watermark`` is an optional
        zero-argument function, plain or async, returning a cheap version of
        the job's input (a max ``updated_at``, a count, an mtime). A firing
        whose watermark equals the one recorded at the job's last success is
        skipped. ``timeout`` bounds one run (see :data:`DEFAULT_JOB_TIMEOUT`)."""
        trigger_args = {
            "year": year,
            "month": month,
            "day": day,
            "week": week,
            "day_of_week": day_of_week,
            "hour": hour,
            "minute": minute,
            "second": second,
        }
        _check_cron_fields(id, trigger_args)
        return self._declare(
            id=id,
            declaration=_Declaration(
                trigger="cron",
                trigger_args={k: v for k, v in trigger_args.items() if v is not None},
                misfire_grace_time=misfire_grace_time,
            ),
            max_attempts=max_attempts,
            retry_min_wait=retry_min_wait,
            retry_max_wait=retry_max_wait,
            misfire_grace_time=misfire_grace_time,
            watermark=watermark,
            timeout=timeout,
        )

    def interval(
        self,
        *,
        id: str,
        weeks: int = 0,
        days: int = 0,
        hours: int = 0,
        minutes: int = 0,
        seconds: int = 0,
        jitter: int | None = None,
        max_attempts: int = 1,
        retry_min_wait: float = 1.0,
        retry_max_wait: float = 30.0,
        misfire_grace_time: int | None = DEFAULT_MISFIRE_GRACE_TIME,
        watermark: WatermarkFunc | None = None,
        timeout: timedelta = DEFAULT_JOB_TIMEOUT,
    ) -> Callable[[F], F]:
        """Declare a job that runs every so often, counted from its last
        finish — across restarts, so a daily interval still fires on a runtime
        restarted more often than daily. ``misfire_grace_time``,
        ``watermark`` and ``timeout`` work as they do for :meth:`cron`."""
        if weeks == days == hours == minutes == seconds == 0:
            raise TaskRegistrationError(f"Job {id!r}: an interval needs a non-zero period")
        trigger_args: dict[str, Any] = {
            "weeks": weeks,
            "days": days,
            "hours": hours,
            "minutes": minutes,
            "seconds": seconds,
        }
        if jitter is not None:
            trigger_args["jitter"] = jitter
        return self._declare(
            id=id,
            declaration=_Declaration(
                trigger="interval",
                trigger_args=trigger_args,
                misfire_grace_time=misfire_grace_time,
                interval=timedelta(
                    weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds
                ),
            ),
            max_attempts=max_attempts,
            retry_min_wait=retry_min_wait,
            retry_max_wait=retry_max_wait,
            misfire_grace_time=misfire_grace_time,
            watermark=watermark,
            timeout=timeout,
        )

    def every(
        self,
        *,
        id: str,
        period: timedelta,
        when: WhenFunc | None = None,
        retry_after: timedelta | None = None,
        check_every: timedelta = DEFAULT_CHECK_EVERY,
        retry_budget: int = DEFAULT_RETRY_BUDGET,
        wake_on: Iterable[str] = (TURN_FINISHED,),
        max_attempts: int = 1,
        retry_min_wait: float = 1.0,
        retry_max_wait: float = 30.0,
        watermark: WatermarkFunc | None = None,
        timeout: timedelta = DEFAULT_JOB_TIMEOUT,
    ) -> Callable[[F], F]:
        """Declare a job that should run about once per ``period``, whenever it
        is convenient — maintenance, not appointments.

        The scheduler checks it every ``check_every`` (and so shortly after
        the startup grace) and runs it when ``period`` has passed since it last
        finished, or ``retry_after`` since a failed finish (default: the
        shorter of ``period`` and one hour). A due time less than one check
        away counts as due, so a daily job does not slip a check later every
        day. ``when`` is an optional zero-argument precondition, plain or
        async — "no chat is running", "the LLM budget has room"; while it is
        false the job waits for a later check. Nothing is tied to a clock
        time, so sleep, shutdown and restarts delay a run but never lose it.
        ``watermark`` and ``timeout`` work as they do for :meth:`cron`.

        After a failure the job retries ``retry_after`` apart, ``retry_budget``
        times; then it waits out ``period`` unless its watermark moves first.
        ``wake_on`` names the runtime moments that check the job early, from
        :data:`SIGNALS` (default: when a turn finishes)."""
        if period <= timedelta(0):
            raise TaskRegistrationError(f"Job {id!r}: 'every' needs a positive period")
        if check_every <= timedelta(0):
            raise TaskRegistrationError(f"Job {id!r}: check_every must be positive")
        if retry_after is None:
            retry_after = min(period, MAX_DEFAULT_RETRY_AFTER)
        if retry_after <= timedelta(0):
            raise TaskRegistrationError(f"Job {id!r}: retry_after must be positive")
        if retry_budget < 1:
            raise TaskRegistrationError(f"Job {id!r}: retry_budget must be at least 1")
        signals = frozenset([wake_on] if isinstance(wake_on, str) else wake_on)
        if unknown := signals - SIGNALS:
            raise TaskRegistrationError(
                f"Job {id!r}: unknown wake_on signal(s) {sorted(unknown)}; "
                f"choose from {sorted(SIGNALS)}"
            )
        if when is not None:
            _declare_parameters(id, when, what="'when' conditions")
        return self._declare(
            id=id,
            declaration=None,
            max_attempts=max_attempts,
            retry_min_wait=retry_min_wait,
            retry_max_wait=retry_max_wait,
            misfire_grace_time=None,
            watermark=watermark,
            timeout=timeout,
            every=EveryPolicy(
                period=period,
                retry_after=retry_after,
                when=when,
                retry_budget=retry_budget,
                wake_on=signals,
                check_every=check_every,
            ),
        )

    def _declare(
        self,
        *,
        id: str,
        declaration: _Declaration | None,
        max_attempts: int,
        retry_min_wait: float,
        retry_max_wait: float,
        misfire_grace_time: int | None,
        watermark: WatermarkFunc | None,
        timeout: timedelta,
        every: EveryPolicy | None = None,
    ) -> Callable[[F], F]:
        job_id = id.strip()
        if not job_id:
            raise TaskRegistrationError("A scheduled job needs a non-empty id")
        if max_attempts < 1:
            raise TaskRegistrationError(f"Job {job_id!r}: max_attempts must be at least 1")
        if retry_min_wait < 0 or retry_max_wait < retry_min_wait:
            raise TaskRegistrationError(
                f"Job {job_id!r}: need 0 <= retry_min_wait <= retry_max_wait"
            )
        if misfire_grace_time is not None and misfire_grace_time <= 0:
            raise TaskRegistrationError(
                f"Job {job_id!r}: misfire_grace_time must be positive, or None for no limit"
            )
        if timeout <= timedelta(0):
            raise TaskRegistrationError(f"Job {job_id!r}: timeout must be positive")
        if watermark is not None:
            _declare_parameters(job_id, watermark, what="watermarks")

        def decorate(func: F) -> F:
            _declare_parameters(job_id, func)
            with shared._registry_lock:
                existing = shared._registry.get(job_id)
                if existing is not None and existing.func is not func:
                    # Two declarations of one id would each replace the other
                    # at start, leaving which one runs down to import order.
                    raise TaskRegistrationError(
                        f"Job id {job_id!r} is already declared by "
                        f"{getattr(existing.func, '__qualname__', existing.func)!r}"
                    )
                shared._registry[job_id] = TaskSpec(
                    func=func,
                    max_attempts=max_attempts,
                    retry_min_wait=retry_min_wait,
                    retry_max_wait=retry_max_wait,
                    watermark=watermark,
                    every=every,
                    timeout=timeout,
                )
                if declaration is not None:
                    self._declarations[job_id] = declaration
            session = self._session
            if declaration is not None:
                if session is not None:
                    # Declared after start (a module imported late): configure()
                    # has run, so the timezone is already the right one.
                    self._add(job_id, declaration)
            elif session is not None:
                session.post(session.request_check, {job_id})  # a late every job
            # Deliberately silent. Declaration happens at *import* time, and
            # the runtime CLI's stdout is a protocol channel: one log line
            # emitted while a task module is imported lands ahead of the JSON
            # response and the caller rejects the whole reply. What was
            # declared is logged at start instead, where stdout is nobody's
            # protocol.
            #
            # Returned unchanged: calling it directly runs it once, with no
            # scheduler and no retry policy in the way.
            return func

        return decorate

    def _add(self, job_id: str, declaration: _Declaration) -> bool:
        """Hand one declared job to APScheduler; whether it took it.

        A bad cron field is refused at declaration and no job names its own
        timezone, so nothing is expected to be refused here. If APScheduler
        refuses one anyway, that job is logged and left unscheduled: it must
        not fail the start, and with it every job."""
        try:
            self._scheduler.add_job(
                _enqueue_firing,
                declaration.trigger,
                args=[job_id],
                id=job_id,
                name=job_id,
                replace_existing=True,
                max_instances=1,
                coalesce=True,
                misfire_grace_time=declaration.misfire_grace_time,
                **declaration.trigger_args,
            )
        except Exception as exc:
            logger.error(
                "scheduler_job_not_scheduled",
                job_id=job_id,
                trigger=declaration.trigger,
                error=str(exc),
                error_type=type(exc).__name__,
            )
            return False
        return True


def _check_cron_fields(job_id: str, trigger_args: Mapping[str, Any]) -> None:
    """Refuse at declaration a cron field APScheduler would refuse at start
    (``hour=25``, ``day_of_week="funday"``): there one bad job stopped every
    job from being scheduled, and nothing said so until 03:15 never came.

    The fields are checked against UTC: declarations run at import, before
    the runtime's timezone is known, and a field's validity does not depend
    on the zone."""
    try:
        CronTrigger(**trigger_args, timezone=UTC)
    except Exception as exc:
        raise TaskRegistrationError(f"Job {job_id!r}: not a cron schedule: {exc}") from exc
