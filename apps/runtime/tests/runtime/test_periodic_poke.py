"""A periodic task can be woken early, from any thread, without piling up ticks."""

from __future__ import annotations

import asyncio
import threading

import pytest
from local_runtime.runtime.periodic import PeriodicTask


async def _ticker(interval: float = 60):
    ticks: list[float] = []
    loop = asyncio.get_running_loop()

    async def tick() -> None:
        ticks.append(loop.time())

    task = PeriodicTask(name="probe", interval_seconds=interval, tick=tick)
    task.start()
    return task, ticks


async def _until(check, timeout: float = 2) -> None:
    async with asyncio.timeout(timeout):
        while not check():
            await asyncio.sleep(0.005)


@pytest.mark.asyncio
async def test_poke_runs_the_next_tick_now_instead_of_after_the_interval():
    task, ticks = await _ticker()
    try:
        task.poke()
        await _until(lambda: len(ticks) == 1)
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_pokes_from_other_threads_wake_the_owner_loop():
    task, ticks = await _ticker()
    try:
        thread = threading.Thread(target=task.poke)
        thread.start()
        thread.join()
        await _until(lambda: len(ticks) == 1)
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_burst_of_pokes_shares_one_tick():
    task, ticks = await _ticker()
    try:
        for _ in range(50):
            task.poke()
        await _until(lambda: len(ticks) >= 1)
        await asyncio.sleep(0.05)
        assert len(ticks) == 1
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_the_interval_still_runs_without_pokes():
    task, ticks = await _ticker(interval=0.02)
    try:
        await _until(lambda: len(ticks) >= 3)
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_poke_before_start_or_after_stop_is_a_no_op():
    task = PeriodicTask(name="idle", interval_seconds=60, tick=lambda: asyncio.sleep(0))
    task.poke()
    task.start()
    await task.stop()
    task.poke()
