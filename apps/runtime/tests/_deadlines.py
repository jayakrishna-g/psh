"""Wall-clock budgets and condition waits for tests.

A loaded CI host (parallel workers, concurrent suites, real daemon starts)
slows every step without any product fault, so a deadline tuned on an idle
machine expires on CI. ``CAIRNLY_TEST_TIMEOUT_SCALE`` (set by
``scripts/test-suite-runner.mjs`` for parallel runs) stretches every wait
here. It never shortens one, and a passing case still returns as soon as its
condition holds, so only a failing case waits longer.

Wait for the thing itself rather than sleeping and asserting afterwards:
``until``/``until_sync`` poll a condition and ``event`` awaits an
``asyncio.Event``, each with a scaled deadline that only guards against hangs.
"""

from __future__ import annotations

import asyncio
import inspect
import math
import os
import time
from collections.abc import Awaitable, Callable

SCALE = float(os.environ.get("CAIRNLY_TEST_TIMEOUT_SCALE") or 1)
if not 1 <= SCALE <= 10:
    raise ValueError(f"CAIRNLY_TEST_TIMEOUT_SCALE must be from 1 to 10, got {SCALE}")


def budget(seconds: float) -> float:
    """Return a wait deadline in seconds, stretched on loaded hosts."""
    return seconds * SCALE


def cli_timeout(seconds: int) -> str:
    """Return a Runtime CLI ``--timeout`` value, stretched on loaded hosts."""
    return str(math.ceil(seconds * SCALE))


async def until(
    condition: Callable[[], object | Awaitable[object]],
    *,
    timeout: float = 10.0,
    interval: float = 0.01,
    message: str = "condition not met in time",
) -> None:
    """Poll ``condition`` (sync or async) until it is truthy, within ``budget(timeout)``."""
    deadline = time.monotonic() + budget(timeout)
    while True:
        result = condition()
        if inspect.isawaitable(result):
            result = await result
        if result:
            return
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        await asyncio.sleep(interval)


def until_sync(
    condition: Callable[[], object],
    *,
    timeout: float = 10.0,
    interval: float = 0.01,
    message: str = "condition not met in time",
) -> None:
    """Poll ``condition`` from a synchronous test (process or thread state)."""
    deadline = time.monotonic() + budget(timeout)
    while not condition():
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        time.sleep(interval)


async def event(ev: asyncio.Event, timeout: float = 10.0) -> None:
    """Wait for ``ev``; the scaled deadline only catches a hang."""
    await asyncio.wait_for(ev.wait(), budget(timeout))
