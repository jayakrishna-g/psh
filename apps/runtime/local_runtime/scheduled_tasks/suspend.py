"""Detect that the host suspended while a scheduled run was in flight.

A laptop that sleeps mid-run freezes the event loop: an ``asyncio.sleep(n)``
entered before the suspend only returns after the wake, having taken far
longer than ``n``. Ticking on a fixed interval and measuring the overshoot is
therefore a portable suspend signal — no platform power APIs, no wall-clock
comparison that an NTP correction could fake.

This matters because the failure a suspend produces is indistinguishable, at
the error-message level, from a real outage: the in-flight request dies and
the retries that follow hit a network stack that has not come back up yet.
Counting that against the task would auto-pause a schedule for something the
task did nothing to cause.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from types import TracebackType

#: How often the watcher ticks. Short enough to bound the blind spot at the
#: start and end of a run, long enough to be free.
TICK_SECONDS = 20.0
#: Overshoot beyond the tick that counts as a suspend rather than ordinary
#: event-loop lag. A busy loop can delay a tick by seconds; nothing short of a
#: suspend delays it by a minute.
SUSPEND_TOLERANCE_SECONDS = 60.0

Clock = Callable[[], float]
Sleeper = Callable[[float], Awaitable[None]]


class SuspendWatcher:
    """Async context manager that reports host suspend time within its scope.

    ``time.monotonic`` is the clock on purpose: it cannot be moved by NTP or a
    DST change, and on every platform we ship it keeps counting across a
    suspend — which is exactly the interval being measured.
    """

    def __init__(
        self,
        *,
        tick_seconds: float = TICK_SECONDS,
        tolerance_seconds: float = SUSPEND_TOLERANCE_SECONDS,
        clock: Clock = time.monotonic,
        sleep: Sleeper | None = None,
    ) -> None:
        self._tick = tick_seconds
        self._tolerance = tolerance_seconds
        self._clock = clock
        self._sleep = sleep or asyncio.sleep
        self._suspended = 0.0
        self._task: asyncio.Task[None] | None = None

    @property
    def suspended_seconds(self) -> float:
        """Total time the host appears to have been suspended in this scope."""
        return self._suspended

    @property
    def suspended(self) -> bool:
        return self._suspended > 0.0

    async def _watch(self) -> None:
        while True:
            before = self._clock()
            await self._sleep(self._tick)
            overshoot = (self._clock() - before) - self._tick
            if overshoot > self._tolerance:
                self._suspended += overshoot

    async def __aenter__(self) -> SuspendWatcher:
        self._task = asyncio.create_task(self._watch())
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        task, self._task = self._task, None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            # The watcher is diagnostics: it must never change how a run ends.
            pass
