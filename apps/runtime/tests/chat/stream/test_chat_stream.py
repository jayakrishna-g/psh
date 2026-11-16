from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.stream.events import Raw, TextDelta, TurnEvent
from local_runtime.chat.stream.policies import (
    BlockCoalesce,
    CriticalBackpressure,
    DropOldest,
    OverflowStrategy,
)
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome


def _ev(i: int) -> TurnEvent:
    return Raw({"type": "n", "i": i})


async def _drain_until(predicate, *, ticks: int = 200) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


# ── ordering ───────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_single_subscriber_receives_events_in_publish_order() -> None:
    stream = ChatStream(chat_id="c", maxsize=2048)
    seen: list[int] = []

    async def handler(ev: TurnEvent) -> None:
        seen.append(ev.payload["i"])

    stream.subscribe(handler)
    for i in range(1000):
        await stream.publish(_ev(i))
    await _drain_until(lambda: len(seen) == 1000)
    assert seen == list(range(1000))


@pytest.mark.asyncio
async def test_fanout_each_subscriber_independent_order() -> None:
    stream = ChatStream(chat_id="c", maxsize=2048)
    fast: list[int] = []
    slow: list[int] = []

    async def fast_h(ev: TurnEvent) -> None:
        fast.append(ev.payload["i"])

    async def slow_h(ev: TurnEvent) -> None:
        await asyncio.sleep(0)
        slow.append(ev.payload["i"])

    stream.subscribe(fast_h)
    stream.subscribe(slow_h)
    for i in range(50):
        await stream.publish(_ev(i))
    await _drain_until(lambda: len(fast) == 50 and len(slow) == 50)
    assert fast == list(range(50))
    assert slow == list(range(50))


@pytest.mark.asyncio
async def test_never_creates_task_per_event(monkeypatch: pytest.MonkeyPatch) -> None:
    import local_runtime.chat.stream.stream as stream_module

    created = {"n": 0}
    real = asyncio.create_task

    def counting(coro, *a, **k):
        created["n"] += 1
        return real(coro, *a, **k)

    monkeypatch.setattr(stream_module.asyncio, "create_task", counting)

    stream = ChatStream(chat_id="c", maxsize=2048)

    async def handler(ev: TurnEvent) -> None: ...

    stream.subscribe(handler)
    assert created["n"] == 1  # one drain task at subscribe
    for i in range(100):
        await stream.publish(_ev(i))
    assert created["n"] == 1  # publishing 100 events created no new tasks


# ── backpressure ─────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_async_publish_awaits_when_a_bounded_queue_is_full() -> None:
    stream = ChatStream(chat_id="c", maxsize=1)
    gate = asyncio.Event()

    async def blocked(ev: TurnEvent) -> None:
        await gate.wait()

    stream.subscribe(blocked, strategy=CriticalBackpressure())

    await stream.publish(_ev(0))  # taken by drain, blocks on gate
    await asyncio.sleep(0)
    await stream.publish(_ev(1))  # fills the size-1 queue

    third = asyncio.ensure_future(stream.publish(_ev(2)))
    await asyncio.sleep(0)
    assert not third.done()  # producer is backpressured (awaiting put)

    gate.set()
    await third  # space frees -> publish completes
    assert third.done()


@pytest.mark.asyncio
async def test_persistence_subscriber_bounded_and_backpressures_producer() -> None:
    stream = ChatStream(chat_id="c", maxsize=1)
    seen: list[int] = []
    release = asyncio.Event()

    async def persistence(ev: TurnEvent) -> None:
        await release.wait()
        seen.append(ev.payload["i"])

    stream.subscribe(persistence, critical=True, strategy=CriticalBackpressure())

    await stream.publish(_ev(0))
    await asyncio.sleep(0)
    await stream.publish(_ev(1))
    pub = asyncio.ensure_future(stream.publish(_ev(2)))
    await asyncio.sleep(0)
    assert not pub.done()  # never drops -> blocks
    release.set()
    await pub
    await _drain_until(lambda: len(seen) == 3)
    assert seen == [0, 1, 2]


@pytest.mark.asyncio
async def test_usage_subscriber_drop_oldest_under_overflow() -> None:
    stream = ChatStream(chat_id="c", maxsize=2)
    strategy = DropOldest()
    seen: list[int] = []
    release = asyncio.Event()

    async def usage(ev: TurnEvent) -> None:
        await release.wait()
        seen.append(ev.payload["i"])

    stream.subscribe(usage, strategy=strategy)

    # First event is pulled by the drain and blocks on `release`; fill the
    # size-2 queue and overflow it.
    await stream.publish(_ev(0))
    await asyncio.sleep(0)
    for i in range(1, 6):
        await stream.publish(_ev(i))

    release.set()
    await _drain_until(lambda: len(seen) >= 3)
    # Newest survive; oldest were dropped and counted.
    assert strategy.dropped >= 1
    assert seen[-1] == 5


@pytest.mark.asyncio
async def test_overflow_strategy_is_pluggable_per_subscriber() -> None:
    stream = ChatStream(chat_id="c", maxsize=8)
    assert isinstance(BlockCoalesce(), OverflowStrategy)
    assert isinstance(DropOldest(), OverflowStrategy)
    assert isinstance(CriticalBackpressure(), OverflowStrategy)
    a = stream.subscribe(lambda e: None, strategy=BlockCoalesce())
    b = stream.subscribe(lambda e: None, strategy=DropOldest())
    assert isinstance(a.strategy, BlockCoalesce)
    assert isinstance(b.strategy, DropOldest)


# ── coalescing ─────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_socketio_subscriber_coalesces_textdeltas_then_blocks() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)
    delivered: list[str] = []
    release = asyncio.Event()

    async def socket(ev: TurnEvent) -> None:
        await release.wait()
        if isinstance(ev, TextDelta):
            delivered.append(ev.text)

    stream.subscribe(socket, strategy=BlockCoalesce())

    for ch in "abcde":
        await stream.publish(TextDelta.of(ch))
    release.set()
    await _drain_until(lambda: "".join(delivered) == "abcde")
    # Coalesced into fewer deliveries than 5 (the slow consumer merged tokens),
    # but no token was dropped.
    assert "".join(delivered) == "abcde"
    assert len(delivered) < 5


@pytest.mark.asyncio
async def test_ordering_preserved_across_coalescing_boundary() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)
    order: list[str] = []
    release = asyncio.Event()

    async def socket(ev: TurnEvent) -> None:
        await release.wait()
        order.append("t:" + ev.text if isinstance(ev, TextDelta) else ev.type)

    stream.subscribe(socket, strategy=BlockCoalesce())

    await stream.publish(TextDelta.of("a"))
    await stream.publish(TextDelta.of("b"))
    await stream.publish(Raw({"type": "tool_call"}))
    await stream.publish(TextDelta.of("c"))
    release.set()
    await _drain_until(lambda: len(order) >= 2 and order[-1] == "t:c")
    # text(s) before tool_call, tool_call, then text after — never reordered.
    assert order[0].startswith("t:")
    assert "tool_call" in order
    assert order.index("tool_call") < order.index("t:c")
    assert "".join(p[2:] for p in order if p.startswith("t:")) == "abc"


# ── cancellation / task_done balance (review Issue #1 verification) ───────


@pytest.mark.asyncio
async def test_cancel_drain_blocked_on_empty_get_is_clean() -> None:
    # Drain blocked on `await queue.get()` (empty queue) then cancelled: must
    # not NameError or unbalance task_done. queue.get() is OUTSIDE the try, so
    # the task_done finally never runs for an item that was never dequeued.
    stream = ChatStream(chat_id="c", maxsize=8)
    seen: list[int] = []

    async def handler(ev: TurnEvent) -> None:
        seen.append(ev.payload["i"])

    sub = stream.subscribe(handler)
    await stream.publish(_ev(0))
    await _drain_until(lambda: seen == [0])  # item consumed; drain now on get()
    await sub.queue.join()  # balanced: unfinished == 0 (task_done ran once)

    sub.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await sub.task
    # No exception leaked from the finally; counter stayed balanced.
    assert sub.queue.qsize() == 0


@pytest.mark.asyncio
async def test_cancel_during_handler_keeps_task_done_balanced() -> None:
    # Cancel WHILE the handler is awaiting (inside the try): the finally runs
    # task_done exactly once for the one dequeued item, so join() still settles.
    stream = ChatStream(chat_id="c", maxsize=8)
    entered = asyncio.Event()

    async def handler(ev: TurnEvent) -> None:
        entered.set()
        await asyncio.Event().wait()  # block inside the try

    sub = stream.subscribe(handler)
    await stream.publish(_ev(0))
    await entered.wait()

    sub.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await sub.task
    await asyncio.wait_for(sub.queue.join(), timeout=1.0)  # balanced -> settles


@pytest.mark.asyncio
async def test_aclose_cancels_drain_blocked_on_get_without_error() -> None:
    # The real aclose path: join() drains the queue (drain ends up blocked on
    # get()), then aclose cancels the task. Must complete cleanly.
    stream = ChatStream(chat_id="c", maxsize=8)
    seen: list[int] = []

    async def persistence(ev: TurnEvent) -> None:
        seen.append(ev.payload["i"])

    sub = stream.subscribe(persistence, critical=True, strategy=CriticalBackpressure())
    for i in range(3):
        await stream.publish(_ev(i))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    assert outcome == TurnOutcome.COMPLETED
    assert seen == [0, 1, 2]
    await asyncio.sleep(0)
    assert sub.task.done()


# ── critical barrier + outcomes ──────────────────────────────────────────


@pytest.mark.asyncio
async def test_aclose_awaits_critical_subscribers_drained() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)
    committed: list[int] = []

    async def persistence(ev: TurnEvent) -> None:
        await asyncio.sleep(0)
        committed.append(ev.payload["i"])

    laggy_best_effort_done = {"v": False}

    async def metrics(ev: TurnEvent) -> None:
        await asyncio.sleep(10)  # would never finish in time
        laggy_best_effort_done["v"] = True

    stream.subscribe(persistence, critical=True, strategy=CriticalBackpressure())
    stream.subscribe(metrics, strategy=DropOldest())

    for i in range(5):
        await stream.publish(_ev(i))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)

    assert outcome == TurnOutcome.COMPLETED
    assert committed == [0, 1, 2, 3, 4]  # critical fully drained
    assert laggy_best_effort_done["v"] is False  # best-effort did not hold aclose


@pytest.mark.asyncio
async def test_critical_subscriber_failure_maps_to_turn_error() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)

    async def persistence(ev: TurnEvent) -> None:
        raise RuntimeError("commit boom")

    stream.subscribe(persistence, critical=True, strategy=CriticalBackpressure())
    await stream.publish(_ev(0))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    assert outcome == TurnOutcome.FAILED


@pytest.mark.asyncio
async def test_critical_subscriber_timeout_does_not_hang_turn() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)

    async def stuck(ev: TurnEvent) -> None:
        await asyncio.Event().wait()  # never returns

    stream.subscribe(stuck, critical=True, strategy=CriticalBackpressure())
    await stream.publish(_ev(0))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=0.05)
    assert outcome == TurnOutcome.PERSIST_FAILED  # bounded, did not hang


@pytest.mark.asyncio
async def test_best_effort_subscriber_exception_isolated() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)
    good: list[int] = []

    async def bad(ev: TurnEvent) -> None:
        raise ValueError("boom")

    async def good_h(ev: TurnEvent) -> None:
        good.append(ev.payload["i"])

    stream.subscribe(bad, strategy=DropOldest())
    stream.subscribe(good_h, critical=True, strategy=CriticalBackpressure())
    for i in range(3):
        await stream.publish(_ev(i))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    assert outcome == TurnOutcome.COMPLETED
    assert good == [0, 1, 2]


@pytest.mark.asyncio
async def test_all_drain_tasks_done_after_aclose() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)

    async def h(ev: TurnEvent) -> None: ...

    s1 = stream.subscribe(h, critical=True, strategy=CriticalBackpressure())
    s2 = stream.subscribe(h, strategy=DropOldest())
    await stream.publish(_ev(0))
    await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    await asyncio.sleep(0)
    assert s1.task is not None and s1.task.done()
    assert s2.task is not None and s2.task.done()


@pytest.mark.asyncio
async def test_request_stop_halts_producer_then_aclose_flushes() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)
    seen: list[int] = []

    async def persistence(ev: TurnEvent) -> None:
        seen.append(ev.payload["i"])

    stream.subscribe(persistence, critical=True, strategy=CriticalBackpressure())
    await stream.publish(_ev(0))
    await stream.publish(_ev(1))
    outcome = await stream.aclose(TurnOutcome.STOPPED, critical_timeout=2.0)
    assert outcome == TurnOutcome.STOPPED
    assert seen == [0, 1]  # queued events flushed before close
    with pytest.raises(RuntimeError):
        await stream.publish(_ev(2))  # publish after close is rejected
