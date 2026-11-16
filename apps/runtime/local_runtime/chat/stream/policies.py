"""Per-subscriber overflow / coalescing strategies (Strategy pattern).

A strategy decides how an event enters a subscriber's bounded queue when full:

* ``BlockCoalesce`` (Socket.IO): never drop. Coalesce adjacent ``TextDelta``s at
  drain time (so a slow client merges tokens instead of dropping them) and block
  the producer if the queue is still full — natural backpressure.
* ``CriticalBackpressure`` (persistence): never drop, always block — a slow
  critical subscriber backpressures the producer.
* ``DropOldest`` (usage/telemetry): bounded; on overflow evict the oldest queued
  event and count the drop. Best-effort.
"""

from __future__ import annotations

import asyncio

from local_runtime.chat.stream.events import TurnEvent


class OverflowStrategy:
    """Default: bounded, block the producer when full (never drop)."""

    #: Whether the drain loop should coalesce adjacent TextDeltas.
    coalesces: bool = False
    #: Count of events dropped by this strategy (0 for non-dropping policies).
    dropped: int = 0

    async def put(self, queue: asyncio.Queue[TurnEvent], event: TurnEvent) -> None:
        await queue.put(event)


class CriticalBackpressure(OverflowStrategy):
    """Never drop; block the producer when full (used by critical subscribers)."""


class BlockCoalesce(OverflowStrategy):
    """Never drop; coalesce adjacent text at drain; block the producer if full."""

    coalesces = True


class DropOldest(OverflowStrategy):
    """On overflow, evict the oldest queued event and count the drop."""

    def __init__(self) -> None:
        self.dropped = 0

    async def put(self, queue: asyncio.Queue[TurnEvent], event: TurnEvent) -> None:
        if queue.full():
            try:
                queue.get_nowait()
                queue.task_done()
                self.dropped += 1
            except asyncio.QueueEmpty:
                pass
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:  # pragma: no cover - racy fallback
            self.dropped += 1
