"""2.2 — persistence as a bounded critical ChatStream subscriber."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.stream.events import Committed, Done, TextDelta
from local_runtime.chat.stream.persistence_subscriber import PersistenceSubscriber
from local_runtime.chat.stream.policies import BlockCoalesce, CriticalBackpressure
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome


async def _drain_until(predicate, *, ticks: int = 200) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_committed_only_emitted_after_durable_commit() -> None:
    # The socket subscriber must not observe `committed` before persistence has
    # durably written it. We record call order across both subscribers.
    order: list[str] = []
    stream = ChatStream(chat_id="c", maxsize=64)

    async def commit(payload: dict) -> None:
        order.append("persisted")

    async def socket(ev) -> None:
        if isinstance(ev, Committed):
            order.append("socket_committed")

    # Persistence first (critical), socket second — both see Committed.
    stream.subscribe(PersistenceSubscriber(commit), critical=True,
                     strategy=CriticalBackpressure())
    stream.subscribe(socket, critical=True, strategy=BlockCoalesce())

    await stream.publish(TextDelta.of("hi"))
    await stream.publish(Committed({"type": "committed_message", "message": {}}))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)

    assert outcome == TurnOutcome.COMPLETED
    assert "persisted" in order
    assert "socket_committed" in order
    assert order.index("persisted") < order.index("socket_committed")


@pytest.mark.asyncio
async def test_critical_barrier_gates_done() -> None:
    committed: list[dict] = []
    release = asyncio.Event()
    stream = ChatStream(chat_id="c", maxsize=64)

    async def commit(payload: dict) -> None:
        await release.wait()
        committed.append(payload)

    stream.subscribe(PersistenceSubscriber(commit), critical=True,
                     strategy=CriticalBackpressure())
    await stream.publish(Committed({"type": "committed_message", "message": {}}))

    aclose = asyncio.ensure_future(
        stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    )
    await asyncio.sleep(0)
    assert not aclose.done()  # blocked until persistence drains
    release.set()
    outcome = await aclose
    assert outcome == TurnOutcome.COMPLETED
    assert len(committed) == 1


@pytest.mark.asyncio
async def test_persistence_failure_maps_to_failed_outcome() -> None:
    stream = ChatStream(chat_id="c", maxsize=64)

    async def commit(payload: dict) -> None:
        raise OSError("disk full")

    stream.subscribe(PersistenceSubscriber(commit), critical=True,
                     strategy=CriticalBackpressure())
    await stream.publish(Committed({"type": "committed_message", "message": {}}))
    outcome = await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)
    assert outcome == TurnOutcome.FAILED  # -> agent maps to ERROR (recoverable)


@pytest.mark.asyncio
async def test_subscriber_ignores_non_committed_events() -> None:
    calls: list[dict] = []

    async def commit(payload: dict) -> None:
        calls.append(payload)

    sub = PersistenceSubscriber(commit)
    await sub(TextDelta.of("x"))
    await sub(Done.of())

    assert calls == []
    assert sub.committed is False

    await sub(Committed({"type": "committed_message", "message": {}}))
    assert len(calls) == 1
    assert sub.committed is True
