"""2.1 — the generator adapter reproduces the legacy wire-dict stream (golden A/B).

The safety net: a scripted producer's wire dicts, run through
``stream_as_generator``, must come out semantically identical (normalized:
strip volatile fields, so benign serialization changes don't false-fail), in
order, with ``committed_message`` before ``done``. Additional subscribers see
the same events.
"""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.stream.events import TurnEvent
from local_runtime.chat.stream.generator_adapter import stream_as_generator
from local_runtime.chat.stream.policies import CriticalBackpressure, DropOldest

# A representative legacy turn: deltas, usage, committed, done.
GOLDEN_TURN: list[dict] = [
    {"type": "text_delta", "text": "Hello"},
    {"type": "text_delta", "text": " world"},
    {"type": "tool_call", "call_id": "c1", "name": "fs", "arguments": "{}"},
    {"type": "tool_result", "call_id": "c1", "name": "fs", "output": "ok"},
    {"type": "usage", "input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    {"type": "committed_message", "mode": "append", "message": {"id": "m1"}},
    {"type": "done"},
]

STOP_TURN: list[dict] = [
    {"type": "text_delta", "text": "partial"},
    {"type": "done"},
]


def _normalize(events: list[dict]) -> list[dict]:
    """Drop volatile fields so comparison is semantic, not byte-for-byte."""
    out = []
    for ev in events:
        clean = {k: v for k, v in ev.items() if k not in ("sequence", "timestamp")}
        out.append(clean)
    return out


def _coalesce_text(events: list[dict]) -> list[dict]:
    """Merge adjacent text_delta dicts (the Socket.IO subscriber coalesces)."""
    merged: list[dict] = []
    for ev in events:
        if (
            ev.get("type") == "text_delta"
            and merged
            and merged[-1].get("type") == "text_delta"
        ):
            merged[-1] = {"type": "text_delta", "text": merged[-1]["text"] + ev["text"]}
        else:
            merged.append(dict(ev))
    return merged


async def _producer(script: list[dict]):
    for wire in script:
        yield wire


async def _collect(script: list[dict], **kwargs) -> list[dict]:
    seen: list[dict] = []
    async for wire in stream_as_generator(
        _producer(script), chat_id="c", **kwargs
    ):
        seen.append(wire)
    return seen


@pytest.mark.asyncio
async def test_adapter_yields_same_wire_dicts_as_legacy_run_turn() -> None:
    out = await _collect(GOLDEN_TURN)
    # Coalescing may merge adjacent text; compare against the coalesced golden.
    assert _normalize(out) == _normalize(_coalesce_text(GOLDEN_TURN))


@pytest.mark.asyncio
async def test_adapter_preserves_committed_before_done() -> None:
    out = await _collect(GOLDEN_TURN)
    types = [e["type"] for e in out]
    assert "committed_message" in types
    assert "done" in types
    assert types.index("committed_message") < types.index("done")
    assert types[-1] == "done"


@pytest.mark.asyncio
async def test_adapter_propagates_stop_done() -> None:
    out = await _collect(STOP_TURN)
    assert out[-1]["type"] == "done"
    assert any(e["type"] == "text_delta" for e in out)


@pytest.mark.asyncio
async def test_adapter_backpressure_does_not_drop_text() -> None:
    # Many small text deltas: all characters survive (coalesced, never dropped).
    script = [{"type": "text_delta", "text": ch} for ch in "abcdefghij"]
    script.append({"type": "done"})
    out = await _collect(script)
    text = "".join(e.get("text", "") for e in out if e["type"] == "text_delta")
    assert text == "abcdefghij"


@pytest.mark.asyncio
async def test_additional_subscriber_sees_all_events() -> None:
    captured: list[str] = []

    def setup(stream) -> None:
        async def sub(ev: TurnEvent) -> None:
            captured.append(ev.type)

        stream.subscribe(sub, strategy=DropOldest(), maxsize=1024)

    out = await _collect(GOLDEN_TURN, setup_subscribers=setup)
    # The output generator still produced the full turn...
    assert out[-1]["type"] == "done"
    # ...and the extra subscriber observed every event type (no coalescing here).
    for _ in range(50):
        if "done" in captured:
            break
        await asyncio.sleep(0)
    assert "committed_message" in captured
    assert "done" in captured


@pytest.mark.asyncio
async def test_adapter_propagates_producer_error() -> None:
    async def boom():
        yield {"type": "text_delta", "text": "x"}
        raise ValueError("producer boom")

    with pytest.raises(ValueError, match="producer boom"):
        async for _ in stream_as_generator(boom(), chat_id="c"):
            pass


@pytest.mark.asyncio
async def test_adapter_propagates_critical_subscriber_failure() -> None:
    async def fail_on_commit(event: TurnEvent) -> None:
        if event.type == "committed_message":
            raise RuntimeError("commit boom")

    def setup(stream) -> None:
        stream.subscribe(
            fail_on_commit,
            critical=True,
            strategy=CriticalBackpressure(),
        )

    with pytest.raises(RuntimeError, match="critical|persist|failed"):
        async for _ in stream_as_generator(
            _producer(GOLDEN_TURN),
            chat_id="c",
            setup_subscribers=setup,
            coalesce=False,
        ):
            pass


@pytest.mark.asyncio
async def test_on_stream_exposes_the_per_turn_stream() -> None:
    # The cutover needs the adapter to hand back the ChatStream it builds so
    # capability emitters can publish into the SAME stream as the producer.
    seen_stream = {}

    def on_stream(stream) -> None:
        seen_stream["s"] = stream

    out = await _collect(GOLDEN_TURN, on_stream=on_stream)
    from local_runtime.chat.stream.stream import ChatStream

    assert isinstance(seen_stream.get("s"), ChatStream)
    assert out[-1]["type"] == "done"


@pytest.mark.asyncio
async def test_external_publisher_events_interleave_into_output() -> None:
    # An emitter publishing into the exposed stream appears in the output,
    # ordered relative to producer events.
    from local_runtime.chat.stream.events import from_wire

    async def producer():
        yield {"type": "text_delta", "text": "a"}
        # external emit happens here, mid-turn
        await stream_holder["s"].publish(from_wire({"type": "plan_saved", "plan": {}}))
        yield {"type": "done"}

    stream_holder: dict = {}
    seen: list[dict] = []
    async for wire in stream_as_generator(
        producer(), chat_id="c", on_stream=lambda s: stream_holder.__setitem__("s", s)
    ):
        seen.append(wire)

    types = [e["type"] for e in seen]
    assert types == ["text_delta", "plan_saved", "done"]


@pytest.mark.asyncio
async def test_caller_provided_stream_is_used() -> None:
    # The caller can create+own the ChatStream (so it can bind a contextvar to
    # it before the producer task is created) and pass it in.
    from local_runtime.chat.stream.stream import ChatStream

    own = ChatStream(chat_id="c", maxsize=64)
    captured = {}
    out = await _collect(
        [{"type": "text_delta", "text": "x"}, {"type": "done"}],
        stream=own,
        on_stream=lambda s: captured.__setitem__("s", s),
    )
    assert captured["s"] is own  # the adapter used the provided stream
    assert [e["type"] for e in out] == ["text_delta", "done"]


@pytest.mark.asyncio
async def test_coalesce_false_keeps_adjacent_text_deltas_separate() -> None:
    # Byte-identical mode: no coalescing, so each text_delta stays its own event
    # (required so run_turn's golden sequence is preserved verbatim).
    script = [
        {"type": "text_delta", "text": "Hello "},
        {"type": "text_delta", "text": "world"},
        {"type": "done"},
    ]
    out = await _collect(script, coalesce=False)
    assert [e["type"] for e in out] == ["text_delta", "text_delta", "done"]
    assert [e["text"] for e in out if e["type"] == "text_delta"] == ["Hello ", "world"]
