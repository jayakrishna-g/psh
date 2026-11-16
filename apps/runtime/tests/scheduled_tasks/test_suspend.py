"""Host-suspend detection: the signal that separates "the task is broken"
from "the laptop lid was closed mid-run"."""

from __future__ import annotations

import asyncio

from local_runtime.scheduled_tasks.suspend import SuspendWatcher


class FakeClock:
    """A monotonic clock the test advances by hand.

    ``sleep`` advances by exactly the requested amount unless a jump is
    queued — a jump models the event loop being frozen, which is what a
    suspend looks like from inside the process.
    """

    def __init__(self, jumps: list[float] | None = None) -> None:
        self.now = 1000.0
        self._jumps = list(jumps or [])

    def __call__(self) -> float:
        return self.now

    async def sleep(self, delay: float) -> None:
        self.now += delay + (self._jumps.pop(0) if self._jumps else 0.0)
        await asyncio.sleep(0)


async def _run_watcher(watcher: SuspendWatcher, ticks: int) -> None:
    async with watcher:
        for _ in range(ticks):
            await asyncio.sleep(0)


async def test_an_ordinary_run_reports_no_suspend():
    clock = FakeClock()
    watcher = SuspendWatcher(tick_seconds=20.0, clock=clock, sleep=clock.sleep)
    await _run_watcher(watcher, ticks=10)
    assert watcher.suspended is False
    assert watcher.suspended_seconds == 0.0


async def test_a_frozen_event_loop_is_reported_as_suspend_time():
    # One tick overshoots by 15 minutes: the machine slept.
    clock = FakeClock(jumps=[900.0])
    watcher = SuspendWatcher(tick_seconds=20.0, clock=clock, sleep=clock.sleep)
    await _run_watcher(watcher, ticks=10)
    assert watcher.suspended is True
    assert watcher.suspended_seconds == 900.0


async def test_ordinary_loop_lag_is_not_mistaken_for_a_suspend():
    # A busy event loop delays ticks by seconds; only a suspend delays them
    # by a minute. Counting lag would mislabel every slow run.
    clock = FakeClock(jumps=[5.0, 12.0, 30.0])
    watcher = SuspendWatcher(
        tick_seconds=20.0, tolerance_seconds=60.0, clock=clock, sleep=clock.sleep
    )
    await _run_watcher(watcher, ticks=10)
    assert watcher.suspended is False


async def test_repeated_suspends_accumulate():
    clock = FakeClock(jumps=[300.0, 0.0, 600.0])
    watcher = SuspendWatcher(tick_seconds=20.0, clock=clock, sleep=clock.sleep)
    await _run_watcher(watcher, ticks=10)
    assert watcher.suspended_seconds == 900.0


async def test_the_watcher_stops_when_its_scope_ends():
    clock = FakeClock()
    watcher = SuspendWatcher(tick_seconds=20.0, clock=clock, sleep=clock.sleep)
    await _run_watcher(watcher, ticks=5)
    settled = clock.now
    # Nothing keeps ticking after the run: a leaked task would keep moving
    # the clock and hold a reference to the finished run.
    for _ in range(10):
        await asyncio.sleep(0)
    assert clock.now == settled


async def test_a_watcher_failure_never_breaks_the_run():
    class Boom(FakeClock):
        async def sleep(self, delay: float) -> None:
            raise RuntimeError("watcher exploded")

    clock = Boom()
    watcher = SuspendWatcher(tick_seconds=20.0, clock=clock, sleep=clock.sleep)
    # Diagnostics must not be able to fail a run that otherwise succeeded.
    await _run_watcher(watcher, ticks=3)
    assert watcher.suspended_seconds == 0.0
