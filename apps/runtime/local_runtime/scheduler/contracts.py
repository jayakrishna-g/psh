"""The scheduler's types: job specs, policies, runs, errors and the metrics sink."""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Literal, Protocol, TypeVar

from local_runtime.scheduler.constants import (
    DEFAULT_CHECK_EVERY,
    DEFAULT_JOB_TIMEOUT,
    DEFAULT_MISFIRE_GRACE_TIME,
    TURN_FINISHED,
)
from local_runtime.scheduler.job_state import DEFAULT_RETRY_BUDGET
from local_runtime.scheduler.log import scheduler_logger

logger = scheduler_logger(__name__)


#: A task, a watermark or a ``when``: a function, plain or ``async``, taking
#: no arguments except ``Depends(...)`` services and a :class:`JobContext`.
TaskFunc = Callable[..., None] | Callable[..., Awaitable[None]]
#: Reads a cheap version of a task's input. ``None`` means "unknown": run.
WatermarkFunc = Callable[..., object] | Callable[..., Awaitable[object]]
#: A precondition for an ``every`` job, such as "no chat is running".
WhenFunc = Callable[..., object] | Callable[..., Awaitable[object]]
F = TypeVar("F", bound=TaskFunc)


class SchedulerMetrics(Protocol):
    """Where job counters go. Nothing is sent anywhere by default: the
    runtime must not start hosted telemetry itself (see ``main.py``), so a
    sink that forwards upstream is handed in through
    :meth:`AppScheduler.configure`.

    Samples are recorded on the scheduler's thread. Given the runtime's
    ``loop`` too, ``configure`` delivers them on that loop; without it the
    sink is called on the scheduler's thread and must be thread-safe."""

    def counter(self, name: str, value: int, tags: Mapping[str, str]) -> None: ...

    def histogram(self, name: str, value: float, tags: Mapping[str, str]) -> None: ...


class _NoMetrics:
    def counter(self, name: str, value: int, tags: Mapping[str, str]) -> None:
        pass

    def histogram(self, name: str, value: float, tags: Mapping[str, str]) -> None:
        pass


class _OnLoopMetrics:
    """Delivers samples on the runtime's event loop. They are recorded on
    the scheduler's thread, and the sink (the event bus) is not
    thread-safe."""

    def __init__(self, sink: SchedulerMetrics, loop: asyncio.AbstractEventLoop) -> None:
        self._sink = sink
        self._loop = loop

    def counter(self, name: str, value: int, tags: Mapping[str, str]) -> None:
        self._deliver(self._sink.counter, name, value, dict(tags))

    def histogram(self, name: str, value: float, tags: Mapping[str, str]) -> None:
        self._deliver(self._sink.histogram, name, value, dict(tags))

    def _deliver(self, method: Callable[..., None], *args: Any) -> None:
        def deliver() -> None:
            try:
                method(*args)
            except Exception as exc:
                logger.warning("scheduler_metrics_failed", error=str(exc))

        try:
            self._loop.call_soon_threadsafe(deliver)
        except RuntimeError:
            pass  # the loop is closed: the runtime is exiting, the sample can go


class RetryableTaskError(Exception):
    """Raise from a task to ask for another attempt within this firing."""


class TaskRegistrationError(ValueError):
    """A declaration the scheduler cannot accept."""


class JobTimeoutError(TimeoutError):
    """A run overran its ``timeout`` and was cancelled or abandoned."""


@dataclass(frozen=True)
class EveryPolicy:
    """When an ``every`` job is due: ``period`` after its last finish, or
    ``retry_after`` after a failed one, and only while ``when`` holds."""

    period: timedelta
    retry_after: timedelta
    when: WhenFunc | None = None
    #: Failed attempts, ``retry_after`` apart, before the job falls back to
    #: ``period`` — or until its watermark moves, which refills the budget.
    retry_budget: int = DEFAULT_RETRY_BUDGET
    #: The signals that check this job early (see :data:`SIGNALS`).
    wake_on: frozenset[str] = frozenset({TURN_FINISHED})
    #: How often this job wants checking; the tick is the shortest declared.
    check_every: timedelta = DEFAULT_CHECK_EVERY


@dataclass(frozen=True)
class TaskSpec:
    """What :func:`run_registered` needs to run one declared job."""

    func: TaskFunc
    max_attempts: int
    retry_min_wait: float
    retry_max_wait: float
    watermark: WatermarkFunc | None = None
    every: EveryPolicy | None = None
    timeout: timedelta = DEFAULT_JOB_TIMEOUT


@dataclass(frozen=True)
class _Declaration:
    """How a declared cron or interval job is handed to APScheduler at start.
    (``every`` jobs have none: the scheduler's tick checks them.)"""

    trigger: Literal["cron", "interval"]
    trigger_args: dict[str, Any] = field(default_factory=dict)
    misfire_grace_time: int | None = DEFAULT_MISFIRE_GRACE_TIME
    #: The period of an ``interval`` job, which it counts from its last finish.
    interval: timedelta | None = None


class _RunToken:
    """Shared by a run and the scheduler, under ``lock``: a run is either
    *finished* (its outcome recorded) or *abandoned* (the scheduler recorded
    a timeout), never both. Once abandoned, the run records nothing more and
    starts no more work. The lock is a thread lock because the watchdog
    abandons a run from the runtime's thread."""

    def __init__(self) -> None:
        # Re-entrant: settling an outcome writes through _bookkeep, which
        # takes the lock again.
        self.lock = threading.RLock()
        self.abandoned = False
        self.finished = False


class _RunAbandoned(Exception):
    """Raised inside a run the scheduler has abandoned, to stop it starting
    another attempt."""


@dataclass
class _Run:
    """A run in progress: a task on a session's loop."""

    job_id: str
    token: _RunToken
    task: asyncio.Task[None]
    started: float
    deadline: float
    timeout: timedelta
    #: Set when the run passed its deadline and was cancelled; ``cancel_by``
    #: is how long it has to unwind before it is abandoned.
    cancel_requested: bool = False
    cancel_by: float = 0.0
