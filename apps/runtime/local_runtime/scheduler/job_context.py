"""``JobContext``: what a running job can learn about itself, and how it
reaches the runtime's event loop.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
from collections.abc import Awaitable
from dataclasses import dataclass
from typing import Any

from local_runtime.scheduler import shared
from local_runtime.scheduler.constants import DEFAULT_RUN_ON_RUNTIME_TIMEOUT
from local_runtime.scheduler.job_state import JobState


@dataclass(frozen=True)
class JobContext:
    """What a job can learn about itself: declare a ``ctx: JobContext``
    parameter on the task, its ``when`` or its ``watermark``."""

    job_id: str
    #: The job's last recorded outcome *before* this firing — for instance
    #: ``previous.last_success_at``, to process only what arrived since.
    #: ``None`` on a first run, or with no state store configured.
    previous: JobState | None

    async def on_runtime(
        self, awaitable: Awaitable[Any], *, timeout: float = DEFAULT_RUN_ON_RUNTIME_TIMEOUT
    ) -> Any:
        """From an ``async def`` job: run ``awaitable`` on the *runtime's*
        event loop and await its result. For async services (the database
        engine, the socket) that only work on that loop.

        Keep it to the call that needs that loop: the coroutine shares it
        with every chat, so it must not block. Raises :class:`TimeoutError`
        after ``timeout`` seconds; the coroutine is cancelled then, and when
        the job itself is cancelled."""
        future = _submit_to_runtime(self.job_id, awaitable)
        try:
            return await asyncio.wait_for(asyncio.wrap_future(future), timeout)
        except TimeoutError:
            raise TimeoutError(
                f"Job {self.job_id!r}: on_runtime did not finish in {timeout:g}s"
            ) from None
        finally:
            future.cancel()  # a no-op once it is done

    def run_on_runtime(
        self, awaitable: Awaitable[Any], *, timeout: float = DEFAULT_RUN_ON_RUNTIME_TIMEOUT
    ) -> Any:
        """The plain-function form of :meth:`on_runtime`: blocks the job
        (and so the scheduler's loop) until the result is back."""
        future = _submit_to_runtime(self.job_id, awaitable)
        try:
            return future.result(timeout)
        except concurrent.futures.TimeoutError:
            future.cancel()
            raise TimeoutError(
                f"Job {self.job_id!r}: run_on_runtime did not finish in {timeout:g}s"
            ) from None


def _submit_to_runtime(job_id: str, awaitable: Awaitable[Any]) -> concurrent.futures.Future[Any]:
    loop = shared._loop
    if loop is None or loop.is_closed():
        _discard(awaitable)
        raise RuntimeError("No runtime event loop is configured for this scheduler")
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is loop:
        _discard(awaitable)
        raise RuntimeError(f"Job {job_id!r} is already on the runtime's event loop")
    return asyncio.run_coroutine_threadsafe(_as_coroutine(awaitable), loop)


async def _as_coroutine(awaitable: Awaitable[Any]) -> Any:
    return await awaitable


def _discard(awaitable: object) -> None:
    if inspect.iscoroutine(awaitable):
        awaitable.close()  # never awaited: close it rather than warn
