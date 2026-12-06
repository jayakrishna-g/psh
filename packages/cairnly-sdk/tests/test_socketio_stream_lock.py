from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

import pytest

from cairnly_sdk.client.session import (
    InMemoryStreamSessionStore,
    StreamSessionState,
    StreamStatus,
    apply_event,
    state_to_snapshot,
)
from cairnly_sdk.client.socketio import CairnlySocketIOServer
from cairnly_sdk.client.ws_protocol import PromptMessage, QueuedPrompt


class CopyingStreamStore:
    """Store that returns detached state copies, like a remote persistence layer."""

    def __init__(self, state: StreamSessionState) -> None:
        self.state = state
        self.flushed: list[str] = []

    async def create(self, state: StreamSessionState) -> None:
        self.state = state.model_copy(deep=True)

    async def load(self, chat_id: str) -> StreamSessionState | None:
        await asyncio.sleep(0)
        if self.state.chat_id != chat_id:
            return None
        return self.state.model_copy(deep=True)

    async def save(self, state: StreamSessionState) -> None:
        await asyncio.sleep(0)
        self.state = state.model_copy(deep=True)

    async def flush(self, chat_id: str) -> None:
        self.flushed.append(chat_id)

    async def mark_terminal(self, chat_id: str) -> None:
        if self.state.chat_id == chat_id:
            self.state.status = StreamStatus.done

    async def cancel(self, chat_id: str) -> None:
        if self.state.chat_id == chat_id:
            self.state.status = StreamStatus.error
            self.state.error = "Cancelled"

    async def delete(self, chat_id: str) -> None:
        return None


class FailingSaveStreamStore(CopyingStreamStore):
    async def save(self, state: StreamSessionState) -> None:
        raise RuntimeError("snapshot save failed")


class FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any], str | None]] = []
        self.background_calls: list[tuple[Any, tuple[Any, ...]]] = []

    async def emit(self, event: str, payload: dict[str, Any], room: str | None = None) -> None:
        await asyncio.sleep(0)
        self.emitted.append((event, payload, room))

    def start_background_task(self, target: Any, *args: Any) -> None:
        self.background_calls.append((target, args))


class FakePromptQueueStore:
    def __init__(self) -> None:
        self.items: list[QueuedPrompt] = []

    async def enqueue(self, message: PromptMessage) -> QueuedPrompt:
        item = QueuedPrompt(
            queue_id=f"queue-{len(self.items) + 1}",
            chat_id=message.chat_id,
            submission_id=message.submission_id,
            submission_payload_hash=message.submission_payload_hash(),
            prompt=message.prompt,
            mode=message.mode,
            parent_message_id=message.parent_message_id,
            service=message.service,
            harness_mode=message.harness_mode,
            llm_id=message.llm_id,
            extra_tool_server_ids=message.extra_tool_server_ids,
            image_urls=message.image_urls,
            scratch_draft_id=message.scratch_draft_id,
            scratch_refs=message.scratch_refs,
            created_at=datetime.now(UTC).isoformat(),
            position=len(self.items) + 1,
        )
        self.items.append(item)
        return item

    async def list(self, chat_id: str) -> list[QueuedPrompt]:
        return [
            item.model_copy(update={"position": position})
            for position, item in enumerate(
                (item for item in self.items if item.chat_id == chat_id and item.state == "queued"),
                start=1,
            )
        ]

    async def claim_next(self, chat_id: str, stream_id: str | None) -> QueuedPrompt | None:
        items = await self.list(chat_id)
        if not items:
            return None
        target = items[0]
        for index, item in enumerate(self.items):
            if item.queue_id == target.queue_id:
                claimed = item.model_copy(update={"state": "starting", "position": 0})
                self.items[index] = claimed
                return claimed
        return None

    async def get_claimed(self, chat_id: str) -> QueuedPrompt | None:
        return next(
            (item for item in self.items if item.chat_id == chat_id and item.state == "starting"),
            None,
        )

    async def list_claimed(self) -> list[QueuedPrompt]:
        return [item for item in self.items if item.state == "starting"]

    async def release_claim(self, chat_id: str, queue_id: str) -> bool:
        for index, item in enumerate(self.items):
            if item.chat_id == chat_id and item.queue_id == queue_id and item.state == "starting":
                self.items[index] = item.model_copy(update={"state": "queued"})
                return True
        return False

    async def complete_claim(self, chat_id: str, queue_id: str) -> bool:
        before = len(self.items)
        self.items = [
            item
            for item in self.items
            if not (
                item.chat_id == chat_id and item.queue_id == queue_id and item.state == "starting"
            )
        ]
        return len(self.items) != before

    async def remove(self, chat_id: str, queue_id: str) -> bool:
        before = len(self.items)
        self.items = [
            item
            for item in self.items
            if not (item.chat_id == chat_id and item.queue_id == queue_id)
        ]
        return len(self.items) != before


class BlockingPromptServer(CairnlySocketIOServer):
    def __init__(self) -> None:
        super().__init__(stream_store=InMemoryStreamSessionStore())
        self.calls = 0
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def handle_prompt(self, sid, msg, stream_id=None) -> None:  # type: ignore[no-untyped-def]
        self.calls += 1
        await self.emit_stream_event(
            msg.chat_id,
            "prompt_committed",
            {
                "submission_id": msg.submission_id,
                "user_message_id": "msg-user-1",
            },
        )
        self.started.set()
        await self.release.wait()


@pytest.mark.asyncio
async def test_emit_stream_event_serializes_store_mutation_per_chat() -> None:
    store = CopyingStreamStore(
        StreamSessionState(stream_id="stream-1", chat_id="chat-1"),
    )
    server = CairnlySocketIOServer(stream_store=store, delta_flush_interval=0)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]

    await asyncio.gather(
        server.emit_stream_event("chat-1", "text_delta", {"text": "A"}),
        server.emit_stream_event("chat-1", "text_delta", {"text": "B"}),
    )

    assert store.state.seq == 2
    assert sorted(store.state.assistant_content) == ["A", "B"]
    assert sorted(payload["seq"] for _, payload, _ in fake_sio.emitted) == [1, 2]


@pytest.mark.asyncio
async def test_emit_stream_event_flushes_only_at_durable_boundaries() -> None:
    store = CopyingStreamStore(
        StreamSessionState(stream_id="stream-1", chat_id="chat-1"),
    )
    server = CairnlySocketIOServer(stream_store=store)
    server.sio = FakeSocketServer()  # type: ignore[assignment]

    await server.emit_stream_event("chat-1", "text_delta", {"text": "A"})
    assert store.flushed == []

    await server.emit_stream_event(
        "chat-1",
        "elicitation_request",
        {"elicitation_id": "elicit-1", "message": "Which date?"},
    )
    assert store.flushed == ["chat-1"]


@pytest.mark.asyncio
async def test_active_chat_accepts_append_prompt_into_fifo_queue() -> None:
    queue = FakePromptQueueStore()
    stream_store = CopyingStreamStore(
        StreamSessionState(stream_id="stream-current", chat_id="chat-1")
    )
    server = CairnlySocketIOServer(
        stream_store=stream_store,
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    server._active_chats["chat-1"] = None

    ack = await server._submit_prompt(
        "sid-1",
        PromptMessage(chat_id="chat-1", prompt="next", enqueue=True),
    )

    assert ack.accepted is True
    assert ack.disposition == "queued"
    assert ack.queue_item is not None
    assert ack.queue_item.prompt == "next"
    assert [item.prompt for item in await queue.list("chat-1")] == ["next"]
    assert fake_sio.emitted[-1][0] == "prompt_queue_updated"

    server._active_chats.pop("chat-1")
    assert await server._start_next_queued_prompt("sid-1", "chat-1") is True
    assert await queue.list("chat-1") == []
    claimed = await queue.get_claimed("chat-1")
    assert claimed is not None
    assert claimed.queue_id == ack.queue_item.queue_id
    await server.mark_queued_prompt_started(
        PromptMessage(
            chat_id="chat-1",
            prompt="next",
            enqueue=True,
            queue_id=claimed.queue_id,
        ),
        stream_store.state.stream_id,
        user_message_id="msg-1",
    )
    assert stream_store.state.active_queue_item is not None
    assert stream_store.state.active_queue_item["queue_id"] == claimed.queue_id
    assert stream_store.state.active_queue_item["user_message_id"] == "msg-1"
    assert [event for event, _, _ in fake_sio.emitted[-2:]] == [
        "prompt_queue_updated",
        "prompt_started",
    ]
    assert len(fake_sio.background_calls) == 1


@pytest.mark.asyncio
async def test_shutdown_releases_claim_for_prompt_cancelled_before_first_step() -> None:
    queue = FakePromptQueueStore()
    msg = PromptMessage(chat_id="chat-1", prompt="keep queued", enqueue=True)
    await queue.enqueue(msg)
    claimed = await queue.claim_next("chat-1", "stream-1")
    assert claimed is not None
    store = InMemoryStreamSessionStore()
    server = CairnlySocketIOServer(stream_store=store, prompt_queue_store=queue)
    fake_sio = FakeSocketServer()
    fake_sio.start_background_task = lambda target, *args: asyncio.create_task(target(*args))
    server.sio = fake_sio
    server.handle_prompt = lambda *_args: pytest.fail("cancelled prompt started")
    await server._activate_prompt("sid-1", msg.model_copy(update={"queue_id": claimed.queue_id}), stream_id="stream-1")
    await server.close()
    assert await queue.get_claimed("chat-1") is None
    assert [item.prompt for item in await queue.list("chat-1")] == ["keep queued"]
    assert "chat-1" not in server._active_chats
    assert "sid-1" not in server._sid_streams
    assert (await store.load("chat-1")).status == StreamStatus.error


@pytest.mark.asyncio
async def test_queue_drain_preserves_the_idempotent_prompt_payload() -> None:
    original = PromptMessage(
        chat_id="chat-1",
        submission_id="sub_1234567890abcdef",
        prompt="next",
        enqueue=True,
        service="gateway",
        harness_mode="plan",
        llm_id="llm-special",
        extra_tool_server_ids=["docs", "browser"],
    )
    queue = FakePromptQueueStore()
    await queue.enqueue(original)
    server = CairnlySocketIOServer(
        stream_store=InMemoryStreamSessionStore(),
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]

    assert await server._start_next_queued_prompt("sid-1", "chat-1") is True
    assert len(fake_sio.background_calls) == 1
    _, background_args = fake_sio.background_calls[0]
    drained = background_args[1]
    assert isinstance(drained, PromptMessage)
    assert drained.submission_payload_hash() == original.submission_payload_hash()
    assert drained.service == "gateway"
    assert drained.harness_mode == "plan"
    assert drained.llm_id == "llm-special"
    assert drained.extra_tool_server_ids == ["docs", "browser"]

    retry = await server._submit_prompt("sid-2", original)
    assert retry.accepted is True
    assert retry.duplicate is True
    assert retry.error_code is None


@pytest.mark.asyncio
async def test_durable_queued_turn_is_not_requeued_when_snapshot_handoff_fails() -> None:
    queue = FakePromptQueueStore()
    await queue.enqueue(
        PromptMessage(chat_id="chat-1", prompt="next", enqueue=True),
    )
    claimed = await queue.claim_next("chat-1", "stream-queued")
    assert claimed is not None
    stream_store = FailingSaveStreamStore(
        StreamSessionState(stream_id="stream-queued", chat_id="chat-1"),
    )
    server = CairnlySocketIOServer(
        stream_store=stream_store,
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]

    async def handle_prompt(
        sid: str,
        message: PromptMessage,
        stream_id: str | None = None,
    ) -> None:
        await server.mark_queued_prompt_started(
            message,
            stream_id,
            user_message_id="msg-durable-1",
        )

    server.handle_prompt = handle_prompt  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="snapshot save failed"):
        await server._run_prompt_with_error_handling(
            "sid-1",
            PromptMessage(
                chat_id="chat-1",
                prompt="next",
                enqueue=True,
                queue_id=claimed.queue_id,
            ),
            "stream-queued",
        )

    assert await queue.list("chat-1") == []
    assert await queue.get_claimed("chat-1") is None


@pytest.mark.asyncio
async def test_active_chat_keeps_rejecting_legacy_non_queue_prompt() -> None:
    queue = FakePromptQueueStore()
    server = CairnlySocketIOServer(prompt_queue_store=queue)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    server._active_chats["chat-1"] = None

    ack = await server._submit_prompt(
        "sid-1",
        PromptMessage(chat_id="chat-1", prompt="next"),
    )

    assert ack.accepted is False
    assert ack.error == "A stream is already active for this chat"
    assert await queue.list("chat-1") == []
    assert fake_sio.emitted == []


@pytest.mark.asyncio
async def test_managed_prompt_rejects_a_concurrent_client_turn() -> None:
    stream_store = CopyingStreamStore(
        StreamSessionState(stream_id="unused", chat_id="other-chat"),
    )
    server = CairnlySocketIOServer(stream_store=stream_store)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    started = asyncio.Event()
    release = asyncio.Event()

    async def run_external(_stream_id: str | None) -> None:
        started.set()
        await release.wait()
        await server.emit_stream_event("chat-1", "done", {})

    task = asyncio.create_task(
        server.run_managed_prompt(
            "bot:turn-1",
            PromptMessage(chat_id="chat-1", prompt="from a bot"),
            run_external,
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1)

    ack = await server._submit_prompt(
        "desktop-sid",
        PromptMessage(chat_id="chat-1", prompt="from Desktop"),
    )

    assert ack.accepted is False
    assert ack.error == "A stream is already active for this chat"
    release.set()
    await asyncio.wait_for(task, timeout=1)
    assert "chat-1" not in server._active_chats


@pytest.mark.asyncio
async def test_completed_prompt_automatically_starts_next_queued_prompt() -> None:
    stream_store = CopyingStreamStore(
        StreamSessionState(stream_id="stream-1", chat_id="chat-1"),
    )
    queue = FakePromptQueueStore()
    await queue.enqueue(
        PromptMessage(chat_id="chat-1", prompt="next", enqueue=True),
    )
    server = CairnlySocketIOServer(
        stream_store=stream_store,
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    server._active_chats["chat-1"] = asyncio.current_task()

    async def handle_prompt(
        sid: str,
        message: PromptMessage,
        stream_id: str | None = None,
    ) -> None:
        await server.emit_stream_event(message.chat_id, "done", {})

    server.handle_prompt = handle_prompt  # type: ignore[method-assign]
    await server._run_prompt_with_error_handling(
        "sid-1",
        PromptMessage(chat_id="chat-1", prompt="current"),
        "stream-1",
    )

    assert await queue.list("chat-1") == []
    assert await queue.get_claimed("chat-1") is not None
    assert len(fake_sio.background_calls) == 1


@pytest.mark.asyncio
async def test_failed_prompt_pauses_queued_prompts() -> None:
    stream_store = CopyingStreamStore(
        StreamSessionState(stream_id="stream-1", chat_id="chat-1"),
    )
    queue = FakePromptQueueStore()
    await queue.enqueue(
        PromptMessage(chat_id="chat-1", prompt="next", enqueue=True),
    )
    server = CairnlySocketIOServer(
        stream_store=stream_store,
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    server._active_chats["chat-1"] = asyncio.current_task()

    async def handle_prompt(
        sid: str,
        message: PromptMessage,
        stream_id: str | None = None,
    ) -> None:
        await server.emit_stream_event(message.chat_id, "error", {"error": "model unavailable"})

    server.handle_prompt = handle_prompt  # type: ignore[method-assign]
    await server._run_prompt_with_error_handling(
        "sid-1",
        PromptMessage(chat_id="chat-1", prompt="current"),
        "stream-1",
    )

    assert [item.prompt for item in await queue.list("chat-1")] == ["next"]
    assert fake_sio.background_calls == []


def _held_events(fake_sio: FakeSocketServer) -> list[bool]:
    return [
        payload["held"] for event, payload, _ in fake_sio.emitted if event == "prompt_queue_updated"
    ]


async def _hold(server: CairnlySocketIOServer, chat_id: str = "chat-1") -> None:
    assert server.hold_prompt_queue(chat_id) is True
    await server.publish_prompt_queue(chat_id)


async def _finish_turn(server: CairnlySocketIOServer) -> None:
    server._active_chats["chat-1"] = asyncio.current_task()

    async def handle_prompt(
        sid: str, message: PromptMessage, stream_id: str | None = None,
    ) -> None:
        await server.emit_stream_event(message.chat_id, "done", {})

    server.handle_prompt = handle_prompt  # type: ignore[method-assign]
    await server._run_prompt_with_error_handling(
        "sid-1", PromptMessage(chat_id="chat-1", prompt="current"), "stream-1",
    )


@pytest.mark.asyncio
async def test_stop_holds_queued_prompts_until_resume() -> None:
    queue = FakePromptQueueStore()
    await queue.enqueue(PromptMessage(chat_id="chat-1", prompt="next", enqueue=True))
    server = CairnlySocketIOServer(
        stream_store=CopyingStreamStore(StreamSessionState(stream_id="stream-1", chat_id="chat-1")),
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]

    await server.handle_cancel("sid-1", {"chat_id": "chat-1"})
    assert _held_events(fake_sio) == [True]
    # A stopped turn that still ends cleanly leaves the queue alone.
    await _finish_turn(server)
    assert [item.prompt for item in await queue.list("chat-1")] == ["next"]
    assert fake_sio.background_calls == []

    assert await server.resume_prompt_queue("sid-1", "chat-1") is True
    assert _held_events(fake_sio)[-1] is False
    assert await queue.list("chat-1") == []
    assert len(fake_sio.background_calls) == 1


@pytest.mark.asyncio
async def test_resume_reports_a_queue_another_start_claimed_first() -> None:
    queue = FakePromptQueueStore()
    await queue.enqueue(PromptMessage(chat_id="chat-1", prompt="next", enqueue=True))
    server = CairnlySocketIOServer(
        stream_store=CopyingStreamStore(StreamSessionState(stream_id="stream-1", chat_id="chat-1")),
        prompt_queue_store=queue,
    )
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    await _hold(server)
    emit = server._emit_prompt_queue_updated
    raced = False

    async def emit_then_start_elsewhere(chat_id: str) -> None:
        nonlocal raced
        await emit(chat_id)
        if not raced and chat_id not in server._held_queues:
            raced = True
            # A just-queued prompt's own start claims the queue first.
            assert await server._start_next_queued_prompt("sid-2", chat_id) is True

    server._emit_prompt_queue_updated = emit_then_start_elsewhere  # type: ignore[method-assign]

    assert await server.resume_prompt_queue("sid-1", "chat-1") is True
    assert raced
    assert await queue.list("chat-1") == []
    assert len(fake_sio.background_calls) == 1


class GatedPromptQueueStore(FakePromptQueueStore):
    def __init__(self) -> None:
        super().__init__()
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def enqueue(self, message: PromptMessage) -> QueuedPrompt:
        self.entered.set()
        await self.release.wait()
        return await super().enqueue(message)


@pytest.mark.asyncio
async def test_a_prompt_in_flight_when_stop_lands_waits_with_the_queue() -> None:
    queue = GatedPromptQueueStore()
    server = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore(), prompt_queue_store=queue)
    server.sio = FakeSocketServer()  # type: ignore[assignment]

    # Sent before the Stop, so it arrives first; the Stop lands mid-enqueue.
    submitting = asyncio.create_task(server._submit_prompt(
        "sid-1", PromptMessage(chat_id="chat-1", prompt="late", enqueue=True),
    ))
    await queue.entered.wait()
    await _hold(server)
    queue.release.set()
    ack = await submitting
    assert ack.accepted is True
    assert ack.disposition == "queued"
    assert await server._start_next_queued_prompt("sid-1", "chat-1") is False
    assert [item.prompt for item in await queue.list("chat-1")] == ["late"]


@pytest.mark.asyncio
async def test_a_message_sent_after_stop_runs_even_if_the_client_still_saw_a_turn() -> None:
    queue = FakePromptQueueStore()
    server = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore(), prompt_queue_store=queue)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    await _hold(server)

    # A stale reconnect snapshot made the client queue it instead of sending it.
    ack = await server._submit_prompt(
        "sid-1", PromptMessage(chat_id="chat-1", prompt="after Stop", enqueue=True),
    )
    assert ack.disposition == "queued"
    assert "chat-1" not in server._held_queues
    assert await server._start_next_queued_prompt("sid-1", "chat-1") is True

    # With held messages waiting it joins them instead: the queue stays paused.
    held_queue = FakePromptQueueStore()
    await held_queue.enqueue(PromptMessage(chat_id="chat-2", prompt="held", enqueue=True))
    paused = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore(), prompt_queue_store=held_queue)
    paused.sio = FakeSocketServer()  # type: ignore[assignment]
    await _hold(paused, "chat-2")
    await paused._submit_prompt("sid-1", PromptMessage(chat_id="chat-2", prompt="new", enqueue=True))
    assert "chat-2" in paused._held_queues
    assert await paused._start_next_queued_prompt("sid-1", "chat-2") is False


@pytest.mark.asyncio
async def test_new_message_runs_ahead_of_a_held_queue() -> None:
    queue = FakePromptQueueStore()
    await queue.enqueue(PromptMessage(chat_id="chat-1", prompt="held", enqueue=True))
    server = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore(), prompt_queue_store=queue)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    await _hold(server)

    ack = await server._submit_prompt("sid-1", PromptMessage(chat_id="chat-1", prompt="new"))
    assert ack.accepted is True
    assert ack.disposition == "started"
    assert "chat-1" in server._held_queues, "The queue stays paused until Resume"
    assert [item.prompt for item in await queue.list("chat-1")] == ["held"]

    # Without a hold, waiting prompts keep their place ahead of a new one.
    server._active_chats.pop("chat-1")
    server._held_queues.clear()
    rejected = await server._submit_prompt("sid-1", PromptMessage(chat_id="chat-1", prompt="other"))
    assert rejected.accepted is False


@pytest.mark.asyncio
async def test_a_new_turn_with_nothing_queued_ends_the_hold() -> None:
    queue = FakePromptQueueStore()
    server = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore(), prompt_queue_store=queue)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    await _hold(server)

    await server._submit_prompt("sid-1", PromptMessage(chat_id="chat-1", prompt="new"))
    assert "chat-1" not in server._held_queues
    assert _held_events(fake_sio) == [True, False]

    # Prompts queued during that turn drain normally afterwards.
    await server._submit_prompt(
        "sid-1", PromptMessage(chat_id="chat-1", prompt="later", enqueue=True),
    )
    server._active_chats.pop("chat-1")
    assert await server._start_next_queued_prompt("sid-1", "chat-1") is True


@pytest.mark.asyncio
async def test_emit_error_preserves_structured_code_in_event_and_snapshot() -> None:
    store = InMemoryStreamSessionStore()
    await store.create(StreamSessionState(stream_id="stream-1", chat_id="chat-1"))
    server = CairnlySocketIOServer(stream_store=store)
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]

    await server.emit_error(
        "chat-1",
        "Scratchpad reference type does not match the staged item",
        code="scratch_reference_mismatch",
    )

    event, payload, room = fake_sio.emitted[-1]
    assert event == "error"
    assert payload["code"] == "scratch_reference_mismatch"
    assert room == "chat:chat-1"
    state = await store.load("chat-1")
    assert state is not None
    assert state.error_code == "scratch_reference_mismatch"


def test_prompt_commit_identity_survives_resume_snapshot() -> None:
    state = StreamSessionState(
        stream_id="stream-1",
        chat_id="chat-1",
        submission_id="sub_1234567890abcdef",
        submission_payload_hash="a" * 64,
    )

    apply_event(
        state,
        "prompt_committed",
        {
            "submission_id": "sub_wrongwrongwrong1",
            "user_message_id": "wrong",
        },
    )
    assert state.prompt_committed is False

    apply_event(
        state,
        "prompt_committed",
        {
            "submission_id": "sub_1234567890abcdef",
            "user_message_id": "msg-user-1",
        },
    )
    snapshot = state_to_snapshot(state)
    assert snapshot["submission_id"] == "sub_1234567890abcdef"
    assert snapshot["prompt_committed"] is True
    assert snapshot["user_message_id"] == "msg-user-1"


@pytest.mark.asyncio
async def test_socket_prompt_retry_reuses_stream_and_rejects_payload_conflict() -> None:
    server = BlockingPromptServer()
    handler = server.sio.handlers["/"]["prompt"]
    payload = {
        "chat_id": "chat-1",
        "submission_id": "sub_1234567890abcdef",
        "prompt": "review",
    }

    first = await handler("sid-1", payload)
    await asyncio.wait_for(server.started.wait(), timeout=1)
    retry = await handler("sid-2", payload)
    conflict = await handler("sid-3", {**payload, "prompt": "changed"})

    assert first["accepted"] is True
    assert retry["accepted"] is True
    assert retry["duplicate"] is True
    assert retry["stream_id"] == first["stream_id"]
    assert retry["prompt_committed"] is True
    assert retry["snapshot"]["submission_id"] == payload["submission_id"]
    assert conflict["accepted"] is False
    assert conflict["error_code"] == "submission_id_conflict"
    assert server.calls == 1

    server.release.set()
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_cancelled_prompt_done_says_it_was_cancelled() -> None:
    """A cancelled turn's ``done`` is marked: it resolved nothing it waited on."""
    server = CairnlySocketIOServer(stream_store=InMemoryStreamSessionStore())
    fake_sio = FakeSocketServer()
    server.sio = fake_sio  # type: ignore[assignment]
    started = asyncio.Event()

    async def _parked(*_args: Any) -> None:
        started.set()
        await asyncio.Event().wait()

    server.handle_prompt = _parked  # type: ignore[method-assign]
    task = asyncio.create_task(
        server._run_prompt_with_error_handling(
            "sid-1", PromptMessage(chat_id="chat-1", prompt="wait"), "stream-1"
        )
    )
    await started.wait()
    task.cancel()
    await task
    done = [payload for event, payload, _ in fake_sio.emitted if event == "done"]
    assert done and done[-1].get("cancelled") is True
