from __future__ import annotations

import asyncio
from typing import Any

import pytest

from cairnly_sdk.client.session import InMemoryStreamSessionStore, StreamSessionState
from cairnly_sdk.client.socketio import CairnlySocketIOServer
from cairnly_sdk.client.stream_batching import (
    STREAM_DELTA_FLUSH_INTERVAL_SECONDS,
    PendingDelta,
    coalescible,
)
from cairnly_sdk.client.ws_protocol import ResumeStreamMessage

# Long enough that nothing flushes on its own during a test step.
HOLD = 10.0


# ---------------------------------------------------------------------------
# Merge rules
# ---------------------------------------------------------------------------


def test_same_kind_and_target_concatenates_content() -> None:
    pending = PendingDelta("text_delta", {"type": "text_delta", "text": "Hel"})
    assert pending.try_merge("text_delta", {"type": "text_delta", "text": "lo"})
    assert pending.try_merge("text_delta", {"type": "text_delta", "text": None})
    assert pending.payload() == {"type": "text_delta", "text": "Hello"}
    assert pending.count == 3


def test_tool_args_merge_only_for_the_same_call() -> None:
    pending = PendingDelta(
        "tool_call_args_delta", {"call_id": "c1", "name": "read", "arguments": '{"pa'},
    )
    assert pending.try_merge(
        "tool_call_args_delta", {"call_id": "c1", "name": "read", "arguments": 'th": 1}'},
    )
    assert not pending.try_merge(
        "tool_call_args_delta", {"call_id": "c2", "name": "read", "arguments": "{}"},
    )
    assert pending.payload()["arguments"] == '{"path": 1}'


def test_other_kinds_and_shapes_do_not_merge() -> None:
    pending = PendingDelta("text_delta", {"text": "a"})
    assert not pending.try_merge("reasoning_delta", {"text": "b"})
    assert not pending.try_merge("text_delta", {"text": "b", "part_index": 2})
    assert not pending.try_merge("text_delta", {"text": ["not", "text"]})
    assert coalescible("text_delta", {"text": "x"})
    assert not coalescible("tool_call", {"call_id": "c1"})
    assert not coalescible("text_delta", {"text": {"rich": True}})


# ---------------------------------------------------------------------------
# Server emit path
# ---------------------------------------------------------------------------


class RecordingSocket:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any]]] = []

    async def emit(self, event: str, payload: dict[str, Any], **_: Any) -> None:
        self.emitted.append((event, payload))

    async def enter_room(self, sid: str, room: str) -> None:
        return None

    def texts(self) -> list[tuple[str, Any]]:
        return [
            (event, payload.get("text", payload.get("arguments", "")))
            for event, payload in self.emitted
        ]


async def _server(interval: float = HOLD) -> tuple[CairnlySocketIOServer, RecordingSocket]:
    store = InMemoryStreamSessionStore()
    server = CairnlySocketIOServer(stream_store=store, delta_flush_interval=interval)
    socket = RecordingSocket()
    server.sio = socket  # type: ignore[assignment]
    await store.create(StreamSessionState(stream_id="stream-1", chat_id="chat-1"))
    return server, socket


async def _deltas(server: CairnlySocketIOServer, *texts: str, event: str = "text_delta") -> None:
    for text in texts:
        await server.emit_stream_event("chat-1", event, {"type": event, "text": text})


@pytest.mark.asyncio
async def test_first_delta_leaves_immediately_and_the_rest_wait_for_the_window() -> None:
    server, socket = await _server()

    await _deltas(server, "Hel", "lo", " wor", "ld")

    assert socket.texts() == [("text_delta", "Hel")]
    await server.mark_stream_terminal("chat-1")
    assert socket.texts() == [("text_delta", "Hel"), ("text_delta", "lo world")]
    await server.close()


@pytest.mark.asyncio
async def test_window_timer_flushes_one_batch_with_one_seq() -> None:
    server, socket = await _server(interval=0.02)

    await _deltas(server, "a", "b", "c")
    await asyncio.sleep(0.06)

    assert socket.texts() == [("text_delta", "a"), ("text_delta", "bc")]
    assert [payload["seq"] for _, payload in socket.emitted] == [1, 2]
    await server.close()


@pytest.mark.asyncio
async def test_other_events_flush_held_deltas_first_in_order() -> None:
    server, socket = await _server()

    await _deltas(server, "Let me ", "check", ".")
    await server.emit_stream_event(
        "chat-1", "tool_call", {"call_id": "c1", "name": "read", "arguments": ""},
    )
    # Text after the tool result leaves at once again.
    await server.emit_stream_event("chat-1", "tool_result", {"call_id": "c1", "output": "ok"})
    await _deltas(server, "Done", "!")
    await server.emit_done("chat-1")

    assert [event for event, _ in socket.emitted] == [
        "text_delta", "text_delta", "tool_call", "tool_result", "text_delta", "text_delta", "done",
    ]
    assert [text for event, text in socket.texts() if event == "text_delta"] == [
        "Let me ", "check.", "Done", "!",
    ]
    assert [payload["seq"] for _, payload in socket.emitted] == list(range(1, 8))
    await server.close()


@pytest.mark.asyncio
async def test_a_different_kind_or_target_flushes_the_held_batch_first() -> None:
    server, socket = await _server()

    await _deltas(server, "think", event="reasoning_delta")
    await _deltas(server, "ing", " hard", event="reasoning_delta")
    await _deltas(server, "Answer", event="text_delta")
    for chunk, call_id in (('{"a"', "c1"), (": 1}", "c1"), ("{}", "c2")):
        await server.emit_stream_event(
            "chat-1",
            "tool_call_args_delta",
            {"call_id": call_id, "name": "read", "arguments": chunk},
        )
    await server.mark_stream_terminal("chat-1")

    assert socket.texts() == [
        ("reasoning_delta", "think"),
        ("reasoning_delta", "ing hard"),
        ("text_delta", "Answer"),
        ("tool_call_args_delta", '{"a": 1}'),
        ("tool_call_args_delta", "{}"),
    ]
    await server.close()


@pytest.mark.asyncio
async def test_cancel_flushes_text_the_model_already_produced() -> None:
    server, socket = await _server()

    await _deltas(server, "partial", " answer")
    await server.handle_cancel("sid-1", {"chat_id": "chat-1"})

    assert socket.texts() == [("text_delta", "partial"), ("text_delta", " answer")]
    assert socket.emitted[-1][1]["seq"] == 2
    await server.close()


@pytest.mark.asyncio
async def test_batches_keep_seq_contiguous_and_replay_matches_live_and_snapshot() -> None:
    server, socket = await _server()

    await _deltas(server, "One", " two")
    await server.emit_stream_event("chat-1", "status", {"status": "running"})
    await _deltas(server, " three", " four", " five")
    await server.emit_stream_event("chat-1", "usage", {"input_tokens": 1})

    live_text = "".join(
        payload["text"] for event, payload in socket.emitted if event == "text_delta"
    )
    seqs = [payload["seq"] for _, payload in socket.emitted]
    assert seqs == list(range(1, len(seqs) + 1))

    replay = await server._handle_resume_stream(
        "sid-2",
        ResumeStreamMessage(
            chat_id="chat-1", stream_id="stream-1", last_seq=1, accept_replay=True,
        ),
    )
    assert replay["status"] == "replay"
    assert [event["data"] for event in replay["events"]] == [
        payload for _, payload in socket.emitted[1:]
    ]

    snapshot = await server._handle_resume_stream(
        "sid-3",
        ResumeStreamMessage(
            chat_id="chat-1", stream_id="stream-1",
        ),
    )
    assert snapshot["snapshot"]["assistant_content"] == live_text == "One two three four five"
    assert snapshot["snapshot"]["seq"] == seqs[-1]
    await server.close()


@pytest.mark.asyncio
async def test_batching_cuts_socket_events_on_a_steady_token_stream() -> None:
    """Scaled 40 tokens/s stream (25 ms apart) against the 50 ms window.

    Both timings are divided by 5 to keep the test quick; only their ratio
    matters for the count.
    """
    scale = 5
    interval = STREAM_DELTA_FLUSH_INTERVAL_SECONDS / scale
    gap = 0.025 / scale
    tokens = 120
    server, socket = await _server(interval=interval)

    for index in range(tokens):
        await _deltas(server, f"t{index} ")
        await asyncio.sleep(gap)
    await server.mark_stream_terminal("chat-1")

    assert "".join(text for _, text in socket.texts()) == "".join(
        f"t{index} " for index in range(tokens)
    )
    # Unbatched: one event per token. Batched: at most one per window.
    assert len(socket.emitted) <= tokens * 0.65, len(socket.emitted)
    await server.close()
