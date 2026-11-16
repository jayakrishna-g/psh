"""Finish owned work before a cancelled caller unwinds."""

from __future__ import annotations

import asyncio
from collections.abc import Callable

import anyio


async def join_owned_task[T](task: asyncio.Future[T]) -> T:
    """Return ``task``'s result; on caller cancellation, wait for it first.

    The caller's cancellation is re-raised only once ``task`` is done, chained
    to the task's own failure if it had one, so whatever the caller holds (a
    lock, a connection) is released after the owned work, never during it.
    """
    # AnyIO repeats cancellation at every await; shield that scope as well
    # as explicit asyncio Task.cancel(), without clearing the caller's stop.
    with anyio.CancelScope(shield=True):
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError as cancelled:
            while not task.done():
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break  # Retrieve the failure below, preserving cancellation.
            try:
                task.result()
            except BaseException as error:
                raise cancelled from error
            raise
    # A shielded scope with no deadline never cancels itself, so it never
    # swallows the exception or the return above.
    raise AssertionError("unreachable")


async def run_blocking[**P, T](fn: Callable[P, T], /, *args: P.args, **kwargs: P.kwargs) -> T:
    """Run blocking ``fn`` in a worker thread, joined even if the caller is cancelled.

    Use it for file writes made under an asyncio lock: abandoning the thread
    on cancellation would release the lock with the write still in flight.
    """
    return await join_owned_task(asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs)))
