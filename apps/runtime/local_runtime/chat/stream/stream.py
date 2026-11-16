"""ChatStream — the per-turn data-plane fan-out.

One instance per chat turn. The producer ``await``s :meth:`publish` (so a slow
or backpressuring subscriber slows the producer rather than dropping events).
Each subscriber owns one bounded ``asyncio.Queue`` drained by exactly one task —
ordering is preserved without a task-per-event.

``aclose`` is the critical barrier: it waits (up to ``critical_timeout``) for
every ``critical`` subscriber to finish processing its queued events before
returning, so the turn is not "done" until persistence has committed. A stuck
critical subscriber times out and the turn maps to ``PERSIST_FAILED`` rather
than hanging forever.
"""

from __future__ import annotations

import asyncio
import enum
from collections.abc import Awaitable, Callable

import structlog

from local_runtime.chat.stream.events import TextDelta, TurnEvent
from local_runtime.chat.stream.policies import (
    OverflowStrategy,
)

logger = structlog.get_logger(__name__)

DEFAULT_QUEUE_SIZE = 256
CRITICAL_DRAIN_TIMEOUT = 10.0
#: How long aclose() waits for cancelled subscribers to unwind. A cancel lands
#: at once unless a handler is mid-write: SQLAlchemy then rolls the connection
#: back (shielded) before the task ends.
UNWIND_TIMEOUT = 5.0


class TurnOutcome(enum.StrEnum):
    COMPLETED = "completed"
    STOPPED = "stopped"
    FAILED = "failed"
    PERSIST_FAILED = "persist_failed"


class Subscription:
    """One subscriber: a bounded queue + a single drain task."""

    def __init__(
        self,
        *,
        handler: Callable[[TurnEvent], Awaitable[None]],
        critical: bool,
        strategy: OverflowStrategy,
        maxsize: int,
    ) -> None:
        self.handler = handler
        self.critical = critical
        self.strategy = strategy
        self.queue: asyncio.Queue[TurnEvent] = asyncio.Queue(maxsize=maxsize)
        self.failed = False
        self.task: asyncio.Task[None] | None = None
        self._pushback: TurnEvent | None = None


class ChatStream:
    """Per-turn ordered, backpressured fan-out to typed subscribers."""

    def __init__(self, *, chat_id: str, maxsize: int = DEFAULT_QUEUE_SIZE) -> None:
        self.chat_id = chat_id
        self._maxsize = maxsize
        self._subs: list[Subscription] = []
        self._closed = False

    # ------------------------------------------------------------------
    def subscribe(
        self,
        handler: Callable[[TurnEvent], Awaitable[None]],
        *,
        critical: bool = False,
        strategy: OverflowStrategy | None = None,
        maxsize: int | None = None,
    ) -> Subscription:
        sub = Subscription(
            handler=handler,
            critical=critical,
            strategy=strategy or OverflowStrategy(),
            maxsize=maxsize or self._maxsize,
        )
        sub.task = asyncio.create_task(self._drain(sub))
        self._subs.append(sub)
        return sub

    async def publish(self, event: TurnEvent) -> None:
        """Enqueue ``event`` to every subscriber per its overflow strategy.

        ``await``s each strategy's ``put``; a blocking (critical / coalesce)
        subscriber whose queue is full backpressures the producer here."""

        if self._closed:
            raise RuntimeError("publish after ChatStream.aclose()")
        for sub in self._subs:
            await sub.strategy.put(sub.queue, event)

    async def aclose(
        self,
        outcome: TurnOutcome,
        *,
        critical_timeout: float = CRITICAL_DRAIN_TIMEOUT,
    ) -> TurnOutcome:
        """Drain criticals (bounded by timeout), cancel the rest, return outcome.

        Cancelled subscribers are waited for (bounded by ``UNWIND_TIMEOUT``),
        never for their remaining events: one cancelled mid-write would
        otherwise finish its cleanup after the turn, racing whatever closes
        next (the runtime's shutdown, a test's database).
        """

        self._closed = True
        timed_out = False
        for sub in self._subs:
            if not sub.critical:
                continue
            try:
                await asyncio.wait_for(sub.queue.join(), timeout=critical_timeout)
            except TimeoutError:
                timed_out = True
                logger.critical(
                    "Critical ChatStream subscriber did not drain; turn marked persist_failed",
                    chat_id=self.chat_id,
                    subscriber=getattr(sub.handler, "__qualname__", repr(sub.handler)),
                )
        tasks = [sub.task for sub in self._subs if sub.task is not None]
        for task in tasks:
            task.cancel()
        if tasks:
            _, unwinding = await asyncio.wait(tasks, timeout=UNWIND_TIMEOUT)
            if unwinding:
                logger.warning(
                    "ChatStream subscribers still unwinding after cancel",
                    chat_id=self.chat_id,
                    count=len(unwinding),
                    timeout_seconds=UNWIND_TIMEOUT,
                )
        if timed_out:
            return TurnOutcome.PERSIST_FAILED
        if any(sub.critical and sub.failed for sub in self._subs):
            return TurnOutcome.FAILED
        return outcome

    @property
    def critical_failed(self) -> bool:
        return any(sub.critical and sub.failed for sub in self._subs)

    # ------------------------------------------------------------------
    async def _drain(self, sub: Subscription) -> None:
        queue = sub.queue
        coalesces = sub.strategy.coalesces
        while True:
            if sub._pushback is not None:
                event = sub._pushback
                sub._pushback = None
            else:
                event = await queue.get()

            delivered = event
            if coalesces and isinstance(event, TextDelta):
                text = event.text
                while True:
                    try:
                        nxt = queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if isinstance(nxt, TextDelta):
                        text += nxt.text
                        queue.task_done()
                    else:
                        sub._pushback = nxt
                        break
                delivered = TextDelta.of(text)

            try:
                if not sub.failed:
                    await sub.handler(delivered)
            except asyncio.CancelledError:
                # The finally below still runs and task_done()s this item, so
                # queue counting stays balanced even on cancellation.
                raise
            except Exception as exc:
                sub.failed = True
                exc.__suppress_context__ = True
                logger.warning(
                    "ChatStream subscriber failed",
                    chat_id=self.chat_id,
                    critical=sub.critical,
                    subscriber=getattr(sub.handler, "__qualname__", repr(sub.handler)),
                    exc_info=(type(exc), exc, exc.__traceback__),
                )
            finally:
                queue.task_done()
