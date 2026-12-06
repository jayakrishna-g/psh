"""Starting the scheduler from the runtime, and trying again when it cannot.

A scheduler that cannot start must not stop the runtime, and a scheduler that
is slow to start must not hold it up either. So the start is a background
task from the first attempt on: the runtime's startup hands it over and
carries on at once. Awaited inline, a state file locked for a few seconds
kept the runtime from serving for 7 to 14 s, in exactly the case this module
exists for.

A runtime lives for weeks, and what stops a start is usually over in seconds:
``scheduler-jobs.db`` locked by an antivirus scan, or by an older runtime
version still shutting down. Giving up at the first failure turned those
seconds into weeks without maintenance. So a failed start is tried again,
further and further apart, until it works or the runtime stops.

The start itself blocks (it opens the state file and waits for the scheduler's
thread), so every attempt runs off the runtime's loop, on a daemon thread of
its own rather than in ``asyncio.to_thread``'s pool: that pool is shared with
chat persistence, and it is joined when the loop closes, so one start stuck on
a locked file held the runtime's exit for as long as it stayed stuck (30 s,
measured). A daemon thread is waited for by nobody.
"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Callable, Mapping
from typing import Protocol

from local_runtime.scheduler.log import scheduler_logger

logger = scheduler_logger(__name__)

#: How long after a failed start the next attempt is made; doubled after each
#: further failure, up to the cap. An attempt costs one open of the state file.
START_RETRY_SECONDS = 60.0
MAX_START_RETRY_SECONDS = 15 * 60.0
#: How long :meth:`SchedulerStartup.stop` waits for an attempt still in flight
#: before it carries on. An attempt it does not wait out undoes its own start.
STOP_WAIT_SECONDS = 5.0


#: The thread an attempt (or the final shutdown) runs on.
STARTUP_THREAD_NAME = "cairnly-scheduler-startup"


class _Stoppable(Protocol):
    def shutdown(self, *, wait: bool = True) -> None: ...


def _in_thread(func: Callable[[], None]) -> asyncio.Future[None]:
    """Run ``func`` on a daemon thread of its own; a future on the calling
    loop for its outcome. Unlike ``asyncio.to_thread``, nothing joins the
    thread when the loop closes, and it takes no slot in the shared pool."""
    loop = asyncio.get_running_loop()
    future: asyncio.Future[None] = loop.create_future()

    def deliver(error: BaseException | None) -> None:
        if future.done():
            return  # the awaiter gave up (cancelled) before the thread finished
        if error is None:
            future.set_result(None)
        else:
            future.set_exception(error)

    def run() -> None:
        error: BaseException | None = None
        try:
            func()
        except Exception as exc:
            error = exc
        except BaseException as exc:  # SystemExit and the like: still an outcome
            error = RuntimeError(f"{type(exc).__name__}: {exc}")
        try:
            loop.call_soon_threadsafe(deliver, error)
        except RuntimeError:
            pass  # the loop is closed: the runtime has gone, nobody is waiting

    threading.Thread(target=run, name=STARTUP_THREAD_NAME, daemon=True).start()
    return future


class SchedulerStartup:
    """Start the scheduler in the background; if it cannot start, keep trying
    until it does.

    ``start`` configures and starts the scheduler, raising if it cannot. It is
    called in a worker thread. ``scheduler.shutdown`` is called after every
    failed attempt (to clear a half-made start) and once from :meth:`stop`.
    """

    def __init__(
        self,
        scheduler: _Stoppable,
        start: Callable[[], None],
        *,
        retry_seconds: float | None = None,
        max_retry_seconds: float | None = None,
        stop_wait_seconds: float | None = None,
        log_context: Mapping[str, object] | None = None,
    ) -> None:
        self._scheduler = scheduler
        self._start = start
        self._retry_seconds = START_RETRY_SECONDS if retry_seconds is None else retry_seconds
        self._max_retry_seconds = (
            MAX_START_RETRY_SECONDS if max_retry_seconds is None else max_retry_seconds
        )
        self._stop_wait_seconds = (
            STOP_WAIT_SECONDS if stop_wait_seconds is None else stop_wait_seconds
        )
        self._task: asyncio.Task[None] | None = None
        self._stop: asyncio.Event | None = None
        #: Read by an attempt in its worker thread: one still in flight when
        #: the runtime stops must not leave a scheduler running behind it.
        self._stopped = threading.Event()
        self._attempts = 0
        self._log = logger.bind(**(log_context or {}))

    def start(self) -> None:
        """Begin starting the scheduler and return at once. Call on the
        runtime's loop. Idempotent while a start is under way."""
        if self._task is not None:
            return
        self._stop = asyncio.Event()
        self._task = asyncio.create_task(self._keep_trying(), name="scheduler-start")

    async def stop(self) -> None:
        """Stop trying, and stop the scheduler if it started."""
        self._stopped.set()
        if self._stop is not None:
            self._stop.set()
        task, self._task = self._task, None
        if task is not None:
            # Between attempts the task ends at once. An attempt in flight is
            # given a moment to finish, so the shutdown below sees what it
            # started; one that takes longer sees ``_stopped`` when it is done
            # and undoes its own start.
            try:
                await asyncio.wait_for(asyncio.shield(task), self._stop_wait_seconds)
            except TimeoutError:
                pass
        await _in_thread(self._scheduler.shutdown)

    async def _keep_trying(self) -> None:
        assert self._stop is not None
        while not self._stop.is_set():
            if await self._attempt():
                if self._attempts > 1:
                    self._log.info("scheduler_recovered", attempts=self._attempts)
                return
            try:
                await asyncio.wait_for(self._stop.wait(), self._next_delay())
                return  # stopped while waiting
            except TimeoutError:
                pass

    async def _attempt(self) -> bool:
        self._attempts += 1
        try:
            await _in_thread(self._start_unless_stopped)
        except Exception as exc:
            retry_in = self._next_delay()
            if self._attempts == 1:
                # The first failure carries the traceback; the rest, one line.
                self._log.exception("scheduler_unavailable", retry_in_seconds=retry_in)
            else:
                self._log.warning(
                    "scheduler_unavailable",
                    attempt=self._attempts,
                    error=str(exc),
                    error_type=type(exc).__name__,
                    retry_in_seconds=retry_in,
                )
            await _in_thread(lambda: self._scheduler.shutdown(wait=False))
            return False
        return not self._stopped.is_set()

    def _start_unless_stopped(self) -> None:
        """On the attempt's own thread, which outlives a ``stop`` that stopped
        waiting for it: this is where a stop that arrived mid-attempt is
        honoured."""
        if self._stopped.is_set():
            return
        self._start()
        if self._stopped.is_set():
            self._scheduler.shutdown(wait=False)

    def _next_delay(self) -> float:
        return min(self._retry_seconds * 2 ** (self._attempts - 1), self._max_retry_seconds)
