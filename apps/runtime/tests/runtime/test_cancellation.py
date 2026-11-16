"""Owned work finishes before a cancelled caller unwinds."""

from __future__ import annotations

import asyncio
import threading
import time

import pytest
from local_runtime.runtime.cancellation import run_blocking


async def test_run_blocking_returns_the_result_off_the_loop() -> None:
    loop_thread = threading.get_ident()

    result = await run_blocking(lambda a, b=0: (a + b, threading.get_ident()), 2, b=3)

    assert result[0] == 5
    assert result[1] != loop_thread


async def test_run_blocking_raises_the_function_error() -> None:
    def fail() -> None:
        raise OSError("disk full")

    with pytest.raises(OSError, match="disk full"):
        await run_blocking(fail)


async def test_cancelled_caller_unwinds_only_after_the_thread_finishes() -> None:
    finished = threading.Event()

    def slow_write() -> None:
        time.sleep(0.2)
        finished.set()

    task = asyncio.create_task(run_blocking(slow_write))
    await asyncio.sleep(0.05)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task
    assert finished.is_set()


async def test_cancelled_caller_keeps_the_thread_failure_as_cause() -> None:
    def slow_failure() -> None:
        time.sleep(0.1)
        raise OSError("replace denied")

    task = asyncio.create_task(run_blocking(slow_failure))
    await asyncio.sleep(0.02)
    task.cancel()

    with pytest.raises(asyncio.CancelledError) as caught:
        await task
    assert isinstance(caught.value.__cause__, OSError)
