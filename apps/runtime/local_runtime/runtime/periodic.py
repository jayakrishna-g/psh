"""Reusable periodic background task with clean start/stop semantics.

Several runtime components need "run this coroutine every N seconds until
shutdown". The registry sweeps (chat-agent idle sweep, workspace stale sweep)
use this; the older hand-rolled loops in ``gateway/health.py`` predate it and
can migrate opportunistically. A cancellable asyncio task that sleeps, ticks,
logs-and-keeps-going on tick errors, and stops cleanly.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

import structlog

logger = structlog.get_logger(__name__)


class PeriodicTask:
    """Run ``tick`` every ``interval_seconds`` on a background asyncio task.

    - ``start()`` is idempotent (a live task is left running).
    - ``stop()`` cancels and awaits the task; safe to call when not started.
    - ``poke()`` runs the next tick now instead of at the end of the interval.
      It is safe from any thread, and pokes that arrive together share a tick.
    - A failing tick is logged and the loop continues — one bad sweep must not
      kill the schedule.
    """

    def __init__(
        self,
        *,
        name: str,
        interval_seconds: float,
        tick: Callable[[], Awaitable[object]],  # its result is ignored
    ) -> None:
        self._name = name
        self._interval = interval_seconds
        self._tick = tick
        self._task: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wake: asyncio.Event | None = None

    @property
    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()

    def start(self) -> None:
        if self.is_running:
            return
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._task = asyncio.create_task(self._run(), name=self._name)

    def poke(self) -> None:
        """Run the next tick as soon as possible. Thread-safe; never raises."""
        loop, wake = self._loop, self._wake
        if loop is None or wake is None or loop.is_closed() or not self.is_running:
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            wake.set()
        else:
            try:
                loop.call_soon_threadsafe(wake.set)
            except RuntimeError:  # pragma: no cover - loop closed concurrently
                pass

    async def stop(self) -> None:
        task = self._task
        if task is None:
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
        self._task = None

    async def _run(self) -> None:
        wake = self._wake
        assert wake is not None
        while True:
            try:
                try:
                    await asyncio.wait_for(wake.wait(), self._interval)
                except TimeoutError:
                    pass
                # Clear before ticking: a poke during the tick schedules another.
                wake.clear()
                await self._tick()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # pragma: no cover — defensive
                logger.warning(
                    "Periodic task tick failed", task=self._name, error=str(exc)
                )
