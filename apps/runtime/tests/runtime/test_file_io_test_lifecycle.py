"""Repeated test loops must not exhaust Linux's native AIO context quota."""

import pytest
from aiofile import async_open
from aiofile.aio import DEFAULT_CONTEXT_STORE


@pytest.mark.parametrize("iteration", range(3))
async def test_completed_test_loops_do_not_retain_file_io_contexts(tmp_path, iteration):
    # Use the actual backend selected on this OS, including native Linux AIO.
    async with async_open(tmp_path / f"record-{iteration}", "w") as handle:
        await handle.write("test evidence")
    assert not any(loop.is_closed() for loop in DEFAULT_CONTEXT_STORE), (
        "aiofile retained contexts from completed test loops"
    )
