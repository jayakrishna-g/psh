"""The scheduler starts in the background, and a start that fails is retried.

What stops a start (a locked state file) is usually over in seconds, and the
runtime lives for weeks. These pin the start-up on a fake scheduler: it never
holds up the caller, not even for the first attempt; a failed start is tried
again; it stops when the runtime stops; and a stop that lands mid-attempt
never leaves a scheduler running behind it.
"""

from __future__ import annotations

import asyncio
import threading
import time

from local_runtime.scheduler.startup import SchedulerStartup
from structlog.testing import capture_logs
from tests.runtime._deadlines import budget


class _Scheduler:
    """Stands in for AppScheduler: ``start`` fails ``failures`` times."""

    def __init__(self, *, failures: int = 0) -> None:
        self.failures = failures
        self.starts = 0
        self.shutdowns: list[bool] = []
        self.running = False
        self.entered = threading.Event()
        self.release = threading.Event()
        self.release.set()

    def start(self) -> None:
        self.starts += 1
        self.entered.set()
        self.release.wait(budget(30))
        if self.starts <= self.failures:
            raise RuntimeError("database is locked")
        self.running = True

    def shutdown(self, *, wait: bool = True) -> None:
        self.shutdowns.append(wait)
        self.running = False


async def _until(condition, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "condition not met in time"
        await asyncio.sleep(0.005)


async def test_a_start_that_works_is_made_once():
    scheduler = _Scheduler()
    startup = SchedulerStartup(scheduler, scheduler.start, retry_seconds=0.01)

    with capture_logs() as logs:
        startup.start()
        await _until(lambda: scheduler.running)
        await asyncio.sleep(0.05)

    assert scheduler.starts == 1
    assert logs == []  # nothing to recover from

    await startup.stop()
    assert not scheduler.running
    assert scheduler.shutdowns == [True]


async def test_starting_never_waits_for_the_first_attempt():
    """Awaited, a state file locked for seconds held up the runtime's whole
    startup. The first attempt is a background task like the retries."""
    scheduler = _Scheduler()
    scheduler.release.clear()  # the first attempt hangs inside start()
    startup = SchedulerStartup(scheduler, scheduler.start, retry_seconds=0.01)

    startup.start()
    try:
        await _until(scheduler.entered.is_set)
        assert not scheduler.running  # still hanging, and the caller is long gone
    finally:
        scheduler.release.set()
        await _until(lambda: scheduler.running)
        await startup.stop()


async def test_starting_twice_makes_one_attempt():
    scheduler = _Scheduler()
    startup = SchedulerStartup(scheduler, scheduler.start, retry_seconds=0.01)

    startup.start()
    startup.start()
    await _until(lambda: scheduler.running)
    await asyncio.sleep(0.05)

    assert scheduler.starts == 1
    await startup.stop()


async def test_a_failed_start_is_retried_until_it_works():
    scheduler = _Scheduler(failures=2)
    startup = SchedulerStartup(scheduler, scheduler.start, retry_seconds=0.01)

    with capture_logs() as logs:
        startup.start()
        await _until(lambda: scheduler.running)
        await asyncio.sleep(0.02)

    assert scheduler.starts == 3
    # Each failed attempt is cleared before the next.
    assert scheduler.shutdowns == [False, False]
    events = [entry["event"] for entry in logs]
    assert events == ["scheduler_unavailable", "scheduler_unavailable", "scheduler_recovered"]
    assert logs[-1]["attempts"] == 3
    await startup.stop()
    assert not scheduler.running


async def test_retries_grow_further_apart_up_to_the_cap():
    scheduler = _Scheduler(failures=10**6)
    startup = SchedulerStartup(
        scheduler, scheduler.start, retry_seconds=0.01, max_retry_seconds=0.04
    )

    with capture_logs() as logs:
        startup.start()
        await _until(lambda: scheduler.starts >= 5)
        await startup.stop()

    delays = [
        entry["retry_in_seconds"] for entry in logs if entry["event"] == "scheduler_unavailable"
    ]
    assert delays[:5] == [0.01, 0.02, 0.04, 0.04, 0.04]


async def test_stopping_ends_the_retries():
    scheduler = _Scheduler(failures=10**6)
    startup = SchedulerStartup(scheduler, scheduler.start, retry_seconds=30)

    startup.start()
    await _until(lambda: scheduler.starts == 1 and scheduler.shutdowns == [False])
    await asyncio.wait_for(startup.stop(), budget(10))
    assert scheduler.starts == 1
    assert not scheduler.running


async def test_a_stop_waits_out_an_attempt_that_is_nearly_done():
    """An attempt in flight is given a moment, so the stop's own shutdown
    sees the scheduler it started."""
    scheduler = _Scheduler()
    scheduler.release.clear()
    startup = SchedulerStartup(
        scheduler, scheduler.start, retry_seconds=0.01, stop_wait_seconds=5
    )
    startup.start()
    await _until(scheduler.entered.is_set)

    asyncio.get_running_loop().call_later(0.1, scheduler.release.set)
    await startup.stop()

    assert scheduler.starts == 1
    assert not scheduler.running
    assert scheduler.shutdowns[-1] is True  # the stop's shutdown came last


async def test_a_stop_during_a_long_attempt_leaves_nothing_running():
    """An attempt the stop does not wait out carries on in its thread: it
    must undo a start that finishes after the runtime stopped."""
    scheduler = _Scheduler()
    scheduler.release.clear()  # the attempt will hang inside start()
    startup = SchedulerStartup(
        scheduler, scheduler.start, retry_seconds=0.01, stop_wait_seconds=0.05
    )
    startup.start()
    await _until(scheduler.entered.is_set)

    await startup.stop()  # gives up waiting after 0.05 s
    assert scheduler.shutdowns == [True]
    scheduler.release.set()  # the hung attempt now finishes its start
    await _until(lambda: scheduler.shutdowns == [True, False])
    await asyncio.sleep(0.05)

    assert scheduler.starts == 1
    assert not scheduler.running
