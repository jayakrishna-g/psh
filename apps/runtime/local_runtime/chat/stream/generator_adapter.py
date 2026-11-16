"""Bridge a wire-dict producer (``run_turn``) onto a per-turn ChatStream.

The migration keystone. ``run_turn`` produces wire dicts; this adapter publishes
each into a :class:`ChatStream` and reconstructs the public ``AsyncGenerator[dict]``
that ``sessions.py`` / Socket.IO consume — one ordered output path that also
carries the capability emitters publishing into the same stream.

Ordering & backpressure: the producer ``await``s ``stream.publish`` directly
(no task-per-event); the Socket.IO output is one subscriber draining its queue.
A slow consumer backpressures the producer through the bounded queues.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from typing import Any

from local_runtime.chat.stream.events import TurnEvent, from_wire
from local_runtime.chat.stream.policies import BlockCoalesce, CriticalBackpressure
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome

SubscriberSetup = Callable[[ChatStream], None]
OnStream = Callable[[ChatStream], None]

class _Done:
    """Marks the end of the output queue."""


_DONE = _Done()


async def stream_as_generator(
    source: AsyncIterator[dict[str, Any]],
    *,
    chat_id: str,
    stream: ChatStream | None = None,
    setup_subscribers: SubscriberSetup | None = None,
    on_stream: OnStream | None = None,
    coalesce: bool = True,
    maxsize: int = 256,
) -> AsyncGenerator[dict[str, Any], None]:
    """Run ``source`` (a wire-dict async iterator) through a ChatStream and
    yield the same wire dicts.

    ``stream`` lets the caller own the ChatStream (so it can bind it to a
    contextvar before the producer task starts); otherwise one is created.

    ``on_stream`` is called with the stream *before* production starts, so
    callers (capability emitters) can publish into the SAME stream as the
    producer — giving one ordered output path.

    ``setup_subscribers`` may attach extra subscribers (usage, persistence)
    before production starts.

    ``coalesce`` selects the Socket.IO output strategy: ``True`` merges adjacent
    text deltas under backpressure (UI optimization); ``False`` preserves every
    event verbatim (byte-identical output — used where the exact wire sequence
    matters, e.g. the run_turn cutover).
    """

    if stream is None:
        stream = ChatStream(chat_id=chat_id, maxsize=maxsize)
    out: asyncio.Queue[dict[str, Any] | _Done] = asyncio.Queue()

    async def _to_output(event: TurnEvent) -> None:
        await out.put(event.to_wire())

    # Socket.IO output: never drop, block the producer on backpressure. Coalesce
    # adjacent text only when requested.
    strategy = BlockCoalesce() if coalesce else CriticalBackpressure()
    stream.subscribe(_to_output, critical=True, strategy=strategy)
    if setup_subscribers is not None:
        setup_subscribers(stream)
    if on_stream is not None:
        on_stream(stream)

    error: BaseException | None = None

    async def _produce() -> None:
        nonlocal error
        outcome = TurnOutcome.COMPLETED
        try:
            async for wire in source:
                await stream.publish(from_wire(wire))
        except asyncio.CancelledError:
            outcome = TurnOutcome.STOPPED
            raise
        except BaseException as exc:  # surface to the consumer after drain
            error = exc
            outcome = TurnOutcome.FAILED
        finally:
            try:
                # Cancellation may land in publish(), outside the source's next
                # read. Join its cleanup here, before announcing a drained turn.
                close_source = getattr(source, "aclose", None)
                if close_source is not None:
                    await close_source()
            finally:
                close_outcome = await stream.aclose(outcome)
                # A critical subscriber (e.g. the persistence commit) that raised or
                # timed out during close must surface to the consumer as an error,
                # not let the generator complete cleanly on a failed commit (CR-004).
                if error is None and close_outcome in (
                    TurnOutcome.FAILED,
                    TurnOutcome.PERSIST_FAILED,
                ):
                    error = RuntimeError(
                        f"critical stream subscriber failed: {close_outcome.value}"
                    )
                await out.put(_DONE)

    producer = asyncio.create_task(_produce())
    try:
        while True:
            item = await out.get()
            if isinstance(item, _Done):
                break
            yield item
    finally:
        if not producer.done():
            producer.cancel()
        try:
            await producer
        except asyncio.CancelledError:
            pass
    if error is not None:
        raise error
