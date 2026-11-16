"""Non-blocking, latest-snapshot publication for foreground terminal output."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable
from typing import Any

Payload = dict[str, Any]
PayloadBuilder = Callable[[bool, int | None], Payload]
PayloadEmitter = Callable[[Payload], Awaitable[None]]

# Defensive anchor for a publisher that ignores cancellation. Normal stream
# publishers cancel immediately; this prevents GC from destroying a rare
# still-running task while the loop is alive.
_DETACHED_TASKS: set[asyncio.Task[None]] = set()


def _release_detached(task: asyncio.Task[None]) -> None:
    _DETACHED_TASKS.discard(task)
    with contextlib.suppress(BaseException):
        task.result()


class LatestSnapshotPublisher:
    """Coalesce running snapshots without putting stream I/O on command paths."""

    def __init__(
        self,
        *,
        build_payload: PayloadBuilder,
        emit: PayloadEmitter,
        interval_seconds: float,
        finish_timeout_seconds: float,
    ) -> None:
        self._build_payload = build_payload
        self._emit = emit
        self._interval_seconds = interval_seconds
        self._finish_timeout_seconds = finish_timeout_seconds
        self._dirty = asyncio.Event()
        self._closed = False
        self._worker: asyncio.Task[None] | None = None

    def start(self) -> None:
        """Start publication and snapshot the initial empty/running state."""
        if self._worker is not None:
            return
        initial = self._build_payload(True, None)
        self._worker = asyncio.create_task(self._run(initial))

    def request_update(self) -> None:
        """Mark output dirty without copying or decoding the unread tail."""
        if self._closed:
            return
        self._dirty.set()

    async def _run(self, initial: Payload) -> None:
        await self._emit(initial)
        last_emit = time.monotonic()
        while True:
            await self._dirty.wait()
            delay = self._interval_seconds - (time.monotonic() - last_emit)
            if delay > 0:
                await asyncio.sleep(delay)
            self._dirty.clear()
            await self._emit(self._build_payload(True, None))
            last_emit = time.monotonic()

    async def finish(self, exit_code: int | None) -> None:
        """Cancel any running update, then publish one bounded terminal event.

        If a publisher does not respond to cancellation within the bound, the
        terminal event is skipped: publishing it ahead of a stale running event
        would resurrect a completed command in the client. The tool result
        remains authoritative regardless of UI publication.
        """
        if self._closed:
            return
        self._closed = True
        worker = self._worker
        if worker is not None:
            if not worker.done():
                worker.cancel()
                try:
                    _done, pending = await asyncio.wait(
                        {worker},
                        timeout=self._finish_timeout_seconds,
                    )
                except asyncio.CancelledError:
                    _DETACHED_TASKS.add(worker)
                    worker.add_done_callback(_release_detached)
                    raise
                if pending:
                    _DETACHED_TASKS.add(worker)
                    worker.add_done_callback(_release_detached)
                    return
            if worker.done():
                with contextlib.suppress(BaseException):
                    worker.result()

        async def _publish_terminal() -> None:
            await self._emit(self._build_payload(False, exit_code))

        terminal: asyncio.Task[None] = asyncio.create_task(_publish_terminal())
        try:
            done, pending = await asyncio.wait(
                {terminal},
                timeout=self._finish_timeout_seconds,
            )
        except asyncio.CancelledError:
            terminal.cancel()
            _DETACHED_TASKS.add(terminal)
            terminal.add_done_callback(_release_detached)
            raise
        if pending:
            terminal.cancel()
            _DETACHED_TASKS.add(terminal)
            terminal.add_done_callback(_release_detached)
            return
        for task in done:
            with contextlib.suppress(BaseException):
                task.result()
