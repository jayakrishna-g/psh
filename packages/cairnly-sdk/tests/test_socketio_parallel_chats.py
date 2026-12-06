from __future__ import annotations

import asyncio
from typing import Any

import pytest

from cairnly_sdk.client.session import InMemoryStreamSessionStore, StreamSessionState
from cairnly_sdk.client.socketio import CairnlySocketIOServer


class RunningSocketBoundary:
    """Run Socket.IO background callbacks while recording network emissions."""

    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any], str | None]] = []
        self.rooms: set[tuple[str, str]] = set()
        self.tasks: list[asyncio.Task[Any]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, Any],
        room: str | None = None,
        to: str | None = None,
    ) -> None:
        await asyncio.sleep(0)
        self.emitted.append((event, payload, room or to))

    async def enter_room(self, sid: str, room: str) -> None:
        self.rooms.add((sid, room))

    def start_background_task(self, target: Any, *args: Any) -> asyncio.Task[Any]:
        task = asyncio.create_task(target(*args))
        self.tasks.append(task)
        return task


class ParallelPromptServer(CairnlySocketIOServer):
    def __init__(self) -> None:
        super().__init__(stream_store=InMemoryStreamSessionStore())
        self.started = {
            "chat-a": asyncio.Event(),
            "chat-b": asyncio.Event(),
        }
        self.release = {
            "chat-a": asyncio.Event(),
            "chat-b": asyncio.Event(),
        }

    async def handle_prompt(self, sid, msg, stream_id=None) -> None:  # type: ignore[no-untyped-def]
        await self.emit_stream_event(
            msg.chat_id,
            "text_delta",
            {"text": f"{msg.chat_id}:first"},
        )
        self.started[msg.chat_id].set()
        await self.release[msg.chat_id].wait()
        await self.emit_stream_event(
            msg.chat_id,
            "text_delta",
            {"text": f"|{msg.chat_id}:second"},
        )
        await self.emit_stream_event(msg.chat_id, "done", {})


@pytest.mark.asyncio
async def test_shutdown_joins_writers_including_a_task_not_started_yet() -> None:
    from cairnly_sdk.client.ws_protocol import PromptMessage

    server = ParallelPromptServer()
    boundary = RunningSocketBoundary()
    server.sio.start_background_task = boundary.start_background_task
    server.sio.emit = boundary.emit
    ack = await server._submit_prompt("client", PromptMessage(chat_id="chat-a", prompt="save me"))
    assert ack.accepted
    await server.close()
    assert all(task.done() for task in boundary.tasks)
    rejected = await server._submit_prompt("client", PromptMessage(chat_id="chat-b", prompt="too late"))
    assert not rejected.accepted


@pytest.mark.asyncio
async def test_cancel_before_prompt_task_starts_releases_chat_admission() -> None:
    from cairnly_sdk.client.ws_protocol import PromptMessage

    server = ParallelPromptServer()
    boundary = RunningSocketBoundary()
    server.sio.start_background_task = boundary.start_background_task
    server.sio.emit = boundary.emit
    try:
        ack = await server._submit_prompt("client", PromptMessage(chat_id="chat-a", prompt="cancel now"))
        assert ack.accepted
        await server.handle_cancel("client", {"chat_id": "chat-a"})
        await asyncio.gather(*boundary.tasks, return_exceptions=True)
        assert not server.started["chat-a"].is_set()
        assert "chat-a" not in server._active_chats
        again = await server._submit_prompt("client", PromptMessage(chat_id="chat-a", prompt="retry"))
        assert again.accepted and again.disposition == "started"
    finally:
        await server.close()


async def _wait_for_chat_to_finish(server: CairnlySocketIOServer, chat_id: str) -> None:
    for _ in range(100):
        if chat_id not in server._active_chats:
            return
        await asyncio.sleep(0)
    raise AssertionError(f"{chat_id} did not finish")


@pytest.mark.asyncio
async def test_parallel_chats_stream_reconnect_cancel_and_finish_independently() -> None:
    server = ParallelPromptServer()
    handlers = server.sio.handlers["/"]
    prompt = handlers["prompt"]
    join_chat = handlers["join_chat"]
    resume_stream = handlers["resume_stream"]
    cancel = handlers["cancel"]
    socket = RunningSocketBoundary()
    server.sio = socket  # type: ignore[assignment]

    ack_a, ack_b = await asyncio.gather(
        prompt("sid-a", {"chat_id": "chat-a", "prompt": "alpha"}),
        prompt("sid-b", {"chat_id": "chat-b", "prompt": "beta"}),
    )
    await asyncio.wait_for(
        asyncio.gather(
            server.started["chat-a"].wait(),
            server.started["chat-b"].wait(),
        ),
        timeout=1,
    )

    assert ack_a["accepted"] is True
    assert ack_b["accepted"] is True
    assert ack_a["stream_id"] != ack_b["stream_id"]

    joined_a, resumed_b = await asyncio.gather(
        join_chat("sid-a-reconnected", {"chat_id": "chat-a"}),
        resume_stream(
            "sid-b-reconnected",
            {"chat_id": "chat-b", "stream_id": ack_b["stream_id"]},
        ),
    )
    assert joined_a["active_stream_id"] == ack_a["stream_id"]
    assert joined_a["snapshot"]["assistant_content"] == "chat-a:first"
    assert joined_a["snapshot"]["seq"] == 1
    assert resumed_b["status"] == "snapshot"
    assert resumed_b["snapshot"]["assistant_content"] == "chat-b:first"
    assert resumed_b["snapshot"]["seq"] == 1

    await cancel("sid-a", {"chat_id": "chat-a"})
    await _wait_for_chat_to_finish(server, "chat-a")
    assert "chat-b" in server._active_chats

    server.release["chat-b"].set()
    await _wait_for_chat_to_finish(server, "chat-b")

    completed_a, completed_b = await asyncio.gather(
        resume_stream(
            "sid-a-after-cancel",
            {"chat_id": "chat-a", "stream_id": ack_a["stream_id"]},
        ),
        resume_stream(
            "sid-b-after-done",
            {"chat_id": "chat-b", "stream_id": ack_b["stream_id"]},
        ),
    )
    assert completed_a["status"] == "completed"
    assert completed_a["snapshot"]["status"] == "error"
    assert completed_a["snapshot"]["error"] == "Cancelled"
    assert completed_a["snapshot"]["assistant_content"] == "chat-a:first"
    assert completed_b["status"] == "completed"
    assert completed_b["snapshot"]["status"] == "done"
    assert completed_b["snapshot"]["assistant_content"] == ("chat-b:first|chat-b:second")
    assert completed_b["snapshot"]["seq"] == 3

    stream_events = [
        (event, payload, destination)
        for event, payload, destination in socket.emitted
        if destination and destination.startswith("chat:")
    ]
    assert stream_events
    for _, payload, destination in stream_events:
        assert destination == f"chat:{payload['chat_id']}"

    text_events = [item for item in stream_events if item[0] == "text_delta"]
    assert [payload["text"] for _, payload, _ in text_events] == [
        "chat-a:first",
        "chat-b:first",
        "|chat-b:second",
    ]
    assert [payload["seq"] for _, payload, _ in text_events] == [1, 1, 2]


@pytest.mark.asyncio
async def test_many_parallel_chats_keep_content_and_sequences_isolated() -> None:
    chat_count = 32
    chunks_per_chat = 20
    store = InMemoryStreamSessionStore()
    server = CairnlySocketIOServer(stream_store=store, delta_flush_interval=0)
    socket = RunningSocketBoundary()
    server.sio = socket  # type: ignore[assignment]

    await asyncio.gather(
        *(
            store.create(StreamSessionState(stream_id=f"stream-{chat}", chat_id=f"chat-{chat}"))
            for chat in range(chat_count)
        )
    )
    await asyncio.gather(
        *(
            server.emit_stream_event(
                f"chat-{chat}",
                "text_delta",
                {"text": f"[{chat}:{chunk}]"},
            )
            for chat in range(chat_count)
            for chunk in range(chunks_per_chat)
        )
    )

    states = await asyncio.gather(*(store.load(f"chat-{chat}") for chat in range(chat_count)))
    for chat, state in enumerate(states):
        assert state is not None
        assert state.stream_id == f"stream-{chat}"
        assert state.seq == chunks_per_chat
        for chunk in range(chunks_per_chat):
            assert state.assistant_content.count(f"[{chat}:{chunk}]") == 1
        for other_chat in range(chat_count):
            if other_chat != chat:
                assert f"[{other_chat}:0]" not in state.assistant_content

    emitted_by_chat: dict[str, list[int]] = {f"chat-{chat}": [] for chat in range(chat_count)}
    for event, payload, destination in socket.emitted:
        assert event == "text_delta"
        assert destination == f"chat:{payload['chat_id']}"
        emitted_by_chat[payload["chat_id"]].append(payload["seq"])
    assert all(
        sorted(sequences) == list(range(1, chunks_per_chat + 1))
        for sequences in emitted_by_chat.values()
    )
