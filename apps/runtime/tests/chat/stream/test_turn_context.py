"""Single per-turn stream context: capabilities publish to the bound stream."""

from __future__ import annotations

import contextvars

import pytest
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome
from local_runtime.chat.stream.turn_context import (
    bind_turn_stream,
    current_turn_stream,
    publish_turn_event,
    reset_turn_stream,
)


@pytest.mark.asyncio
async def test_publish_goes_to_bound_stream() -> None:
    stream = ChatStream(chat_id="c", maxsize=16)
    seen: list[dict] = []
    stream.subscribe(lambda ev: _record(seen, ev), critical=True)

    token = bind_turn_stream(stream)
    try:
        assert current_turn_stream() is stream
        await publish_turn_event("plan_saved", {"plan": {"id": "p"}})
    finally:
        reset_turn_stream(token)

    await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=1.0)
    assert [e["type"] for e in seen] == ["plan_saved"]
    assert seen[0]["plan"] == {"id": "p"}


@pytest.mark.asyncio
async def test_publish_without_binding_is_noop() -> None:
    # No stream bound -> publish silently drops (no crash).
    assert current_turn_stream() is None
    await publish_turn_event("plan_saved", {"plan": {}})


@pytest.mark.asyncio
async def test_event_type_always_wins_over_payload_type() -> None:
    stream = ChatStream(chat_id="c", maxsize=16)
    seen: list[dict] = []
    stream.subscribe(lambda ev: _record(seen, ev), critical=True)
    token = bind_turn_stream(stream)
    try:
        await publish_turn_event("context_usage", {"type": "stale", "tokens": 5})
    finally:
        reset_turn_stream(token)
    await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=1.0)
    assert seen[0]["type"] == "context_usage"
    assert seen[0]["tokens"] == 5


def test_reset_tolerates_cross_context_finalization() -> None:
    # Mirrors GC finalization of an abandoned async generator: the token is
    # created in one context but ``reset`` is attempted from another. Real
    # contextvar reset raises ValueError here; reset_turn_stream must swallow it
    # so the (unawaited) finalizer task doesn't surface a noisy traceback.
    stream = ChatStream(chat_id="c", maxsize=16)
    token = contextvars.copy_context().run(bind_turn_stream, stream)
    # Not raising is the assertion.
    reset_turn_stream(token)


async def _record(sink: list, event) -> None:
    sink.append(event.to_wire())
