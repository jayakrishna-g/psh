from __future__ import annotations

from typing import Any

import pytest

from cairnly_sdk.client.session import (
    InMemoryStreamSessionStore,
    StreamSessionState,
    StreamStatus,
)
from cairnly_sdk.client.socketio import CairnlySocketIOServer
from cairnly_sdk.client.stream_replay import StreamReplayBuffer, StreamReplayRegistry
from cairnly_sdk.client.ws_protocol import ResumeStreamAck

# ---------------------------------------------------------------------------
# Buffer
# ---------------------------------------------------------------------------


def _fill(buffer: StreamReplayBuffer, first: int, last: int) -> None:
    for seq in range(first, last + 1):
        buffer.append(seq, "text_delta", {"text": f"t{seq}", "seq": seq})


def _seqs(events: list[dict[str, Any]] | None) -> list[int]:
    assert events is not None
    return [event["data"]["seq"] for event in events]


def test_buffer_returns_only_events_after_cursor() -> None:
    buffer = StreamReplayBuffer("s1", max_events=100, max_bytes=1 << 20)
    _fill(buffer, 1, 5)

    assert _seqs(buffer.events_after(2, 5)) == [3, 4, 5]
    assert _seqs(buffer.events_after(0, 5)) == [1, 2, 3, 4, 5]
    assert buffer.events_after(5, 5) == []
    assert buffer.events_after(2, 5)[0]["event"] == "text_delta"  # type: ignore[index]


def test_buffer_refuses_gaps_it_no_longer_holds() -> None:
    buffer = StreamReplayBuffer("s1", max_events=3, max_bytes=1 << 20)
    _fill(buffer, 1, 6)

    assert buffer.floor_seq == 3
    assert _seqs(buffer.events_after(3, 6)) == [4, 5, 6]
    assert buffer.events_after(2, 6) is None
    # A cursor ahead of the stream, or a buffer behind the session, never replays.
    assert buffer.events_after(7, 6) is None
    assert buffer.events_after(4, 7) is None


def test_buffer_trims_by_bytes_and_drops_oversized_events() -> None:
    buffer = StreamReplayBuffer("s1", max_events=100, max_bytes=200)
    _fill(buffer, 1, 10)
    events = buffer.events_after(buffer.floor_seq or 0, 10)
    assert events is not None and 0 < len(events) < 10

    buffer.append(11, "tool_result", {"content": "x" * 500, "seq": 11})
    assert buffer.floor_seq == 11
    assert buffer.events_after(10, 11) is None
    assert buffer.events_after(11, 11) == []


def test_buffer_restarts_history_on_seq_jump() -> None:
    buffer = StreamReplayBuffer("s1", max_events=100, max_bytes=1 << 20)
    _fill(buffer, 1, 3)
    buffer.append(8, "text_delta", {"seq": 8})

    assert buffer.events_after(3, 8) is None
    assert _seqs(buffer.events_after(7, 8)) == [8]


def test_registry_keys_by_stream_and_requires_terminal_event_for_finished_streams() -> None:
    registry = StreamReplayRegistry(max_events=10, max_bytes=1 << 20, max_streams=2)
    for seq in (1, 2):
        registry.record("chat-a", "s1", seq, "text_delta", {"seq": seq})

    assert registry.events_after("chat-a", "other", 1, 2) is None
    assert registry.events_after("chat-a", "s1", 1, 2, terminal=True) is None
    registry.record("chat-a", "s1", 3, "done", {"seq": 3})
    assert _seqs(registry.events_after("chat-a", "s1", 1, 3, terminal=True)) == [2, 3]

    # A new stream on the chat replaces the old history.
    registry.record("chat-a", "s2", 1, "text_delta", {"seq": 1})
    assert registry.events_after("chat-a", "s1", 1, 3) is None

    # Only the most recent streams keep a buffer.
    registry.record("chat-b", "s3", 1, "text_delta", {"seq": 1})
    registry.record("chat-c", "s4", 1, "text_delta", {"seq": 1})
    assert registry.events_after("chat-a", "s2", 0, 1) is None
    assert registry.events_after("chat-c", "s4", 0, 1) is not None


# ---------------------------------------------------------------------------
# Server resume / join
# ---------------------------------------------------------------------------


class RecordingSocket:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any], str | None, str | None]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, Any],
        room: str | None = None,
        to: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room, to))

    async def enter_room(self, sid: str, room: str) -> None:
        return None


async def _server_with_stream(
    deltas: int, **kwargs: Any,
) -> tuple[CairnlySocketIOServer, RecordingSocket, dict[str, Any]]:
    store = InMemoryStreamSessionStore()
    # One seq per delta keeps these cursor tests readable; batching has its own.
    server = CairnlySocketIOServer(stream_store=store, delta_flush_interval=0, **kwargs)
    handlers = dict(server.sio.handlers["/"])
    socket = RecordingSocket()
    server.sio = socket  # type: ignore[assignment]
    await store.create(StreamSessionState(stream_id="stream-1", chat_id="chat-1"))
    for index in range(deltas):
        await server.emit_stream_event("chat-1", "text_delta", {"text": f"w{index} "})
    return server, socket, handlers


@pytest.mark.asyncio
async def test_resume_replays_only_missed_events() -> None:
    server, _socket, handlers = await _server_with_stream(5)

    ack = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 3, "accept_replay": True},
    )

    assert ack["status"] == "replay"
    assert ack["snapshot"] is None
    assert [event["event"] for event in ack["events"]] == ["text_delta", "text_delta"]
    assert [event["data"]["seq"] for event in ack["events"]] == [4, 5]
    assert [event["data"]["text"] for event in ack["events"]] == ["w3 ", "w4 "]
    assert all(event["data"]["stream_id"] == "stream-1" for event in ack["events"])
    ResumeStreamAck.model_validate(ack)


@pytest.mark.asyncio
async def test_resume_without_opt_in_keeps_snapshot_for_older_clients() -> None:
    server, _socket, handlers = await _server_with_stream(3)

    ack = await handlers["resume_stream"](
        "sid-2", {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 1},
    )

    assert ack["status"] == "snapshot"
    assert ack["events"] is None
    assert ack["snapshot"]["assistant_content"] == "w0 w1 w2 "
    assert ack["snapshot"]["seq"] == 3


@pytest.mark.asyncio
async def test_resume_falls_back_to_snapshot_outside_buffer() -> None:
    server, _socket, handlers = await _server_with_stream(10, replay_max_events=4)

    behind = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 2, "accept_replay": True},
    )
    no_cursor = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": None, "accept_replay": True},
    )
    inside = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 7, "accept_replay": True},
    )

    assert behind["status"] == "snapshot"
    assert behind["snapshot"]["seq"] == 10
    assert no_cursor["status"] == "snapshot"
    assert inside["status"] == "replay"
    assert [event["data"]["seq"] for event in inside["events"]] == [8, 9, 10]


@pytest.mark.asyncio
async def test_resume_disabled_buffer_always_snapshots() -> None:
    server, _socket, handlers = await _server_with_stream(3, replay_max_events=0)

    ack = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 2, "accept_replay": True},
    )

    assert ack["status"] == "snapshot"


@pytest.mark.asyncio
async def test_resume_replays_finished_stream_through_done() -> None:
    server, _socket, handlers = await _server_with_stream(3)
    await server.emit_done("chat-1")

    ack = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 2, "accept_replay": True},
    )

    assert ack["status"] == "replay"
    assert [event["event"] for event in ack["events"]] == ["text_delta", "done"]


@pytest.mark.asyncio
async def test_resume_cancelled_stream_uses_terminal_snapshot() -> None:
    server, _socket, handlers = await _server_with_stream(3)
    assert server.stream_store is not None
    await server.stream_store.cancel("chat-1")
    await server.mark_stream_terminal("chat-1")

    ack = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 2, "accept_replay": True},
    )

    assert ack["status"] == "completed"
    assert ack["snapshot"]["status"] == StreamStatus.error.value


@pytest.mark.asyncio
async def test_resume_other_stream_is_not_active() -> None:
    server, _socket, handlers = await _server_with_stream(3)

    ack = await handlers["resume_stream"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-old", "last_seq": 2, "accept_replay": True},
    )

    assert ack["status"] == "no_active_stream"


@pytest.mark.asyncio
async def test_join_with_replayable_cursor_skips_both_snapshots() -> None:
    server, socket, handlers = await _server_with_stream(5)

    ack = await handlers["join_chat"](
        "sid-2",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 4, "accept_replay": True},
    )

    assert ack["active_stream_id"] == "stream-1"
    assert ack["snapshot"] is None
    assert not [item for item in socket.emitted if item[0] == "stream_snapshot"]


@pytest.mark.asyncio
async def test_join_without_usable_cursor_keeps_snapshots() -> None:
    server, socket, handlers = await _server_with_stream(5, replay_max_events=2)

    legacy = await handlers["join_chat"]("sid-2", {"chat_id": "chat-1"})
    stale = await handlers["join_chat"](
        "sid-3",
        {"chat_id": "chat-1", "stream_id": "stream-1", "last_seq": 1, "accept_replay": True},
    )

    for ack in (legacy, stale):
        assert ack["active_stream_id"] == "stream-1"
        assert ack["snapshot"]["seq"] == 5
    snapshots = [item for item in socket.emitted if item[0] == "stream_snapshot"]
    assert [item[3] for item in snapshots] == ["sid-2", "sid-3"]
