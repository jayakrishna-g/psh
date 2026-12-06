"""A queued attachment's display metadata survives admission and reconnect."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.scratchpad.schema import ScratchType
from cairnly_sdk.client.session import state_to_snapshot
from cairnly_sdk.client.ws_protocol import PromptMessage, StreamSnapshotMessage

from tests.integration.test_parallel_chat_admission import (
    _seed_chats,
    _use_model,
    admission_manager,  # noqa: F401
)


@pytest.mark.parametrize("model_fails", [False, True])
async def test_queued_attachment_metadata_reaches_start_and_reconnect_before_model_result(
    admission_manager, seeded, tmp_path, monkeypatch, model_fails,  # noqa: F811
):
    manager = admission_manager
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory))
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["attachment-chat"], ["attachment-workspace"])
    first_entered, release_first, second_entered, release_second = (asyncio.Event() for _ in range(4))
    calls = 0

    async def respond(messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            first_entered.set()
            await release_first.wait()
            yield "First answer"
        else:
            second_entered.set()
            await release_second.wait()
            if model_fails:
                raise RuntimeError("Controlled failure after durable attachment admission")
            yield "Attachment answer"

    _use_model(manager, monkeypatch, respond)
    started = asyncio.Queue()
    terminal = asyncio.Event()
    emit = server.sio.emit

    async def capture(event, data, **kwargs):
        if event == "prompt_started":
            started.put_nowait(data)
        if calls >= 2 and event in {"done", "error"}:
            terminal.set()
        await emit(event, data, **kwargs)

    monkeypatch.setattr(server.sio, "emit", capture)

    async def enter_room(*args, **kwargs):
        pass

    monkeypatch.setattr(server.sio, "enter_room", enter_room)

    async def chunks():
        yield b"Attached evidence"

    draft = await manager.scratchpad.create_draft("attachment-workspace", draft_id="draft_queueattachment")
    item = await manager.scratchpad.stage_local(
        "attachment-workspace", draft.draft_id, upload_id="upload_queueattachment",
        scratch_type=ScratchType.FILE, display_name="evidence.txt", media_type="text/plain", chunks=chunks(),
    )
    try:
        await server._submit_prompt("client", PromptMessage(chat_id="attachment-chat", prompt="First"))
        await asyncio.wait_for(first_entered.wait(), 10)
        ack = await server._submit_prompt("client", PromptMessage(
            chat_id="attachment-chat", prompt=f"Inspect {item.token}", enqueue=True,
            scratch_draft_id=draft.draft_id,
            scratch_refs=[{"scratch_type": "file", "ref_id": item.ref_id}],
        ))
        assert ack.accepted and ack.disposition == "queued"
        assert ack.queue_item.user_content_parts is None
        release_first.set()
        event = await asyncio.wait_for(started.get(), 10)
        await asyncio.wait_for(second_entered.wait(), 10)
        queued = event["queue_item"]
        line = await manager.message_store.read_active_message_line(
            workspace_id="attachment-workspace", chat_id="attachment-chat", message_id=queued["user_message_id"],
        )
        expected = manager.message_store.extract_user_scratch_refs(line, message_id=queued["user_message_id"])
        assert expected and expected[0]["display_name"] == "evidence.txt"
        assert queued.get("user_content_parts") == expected
        state = await server.stream_store.load("attachment-chat")
        snapshot = StreamSnapshotMessage.model_validate(state_to_snapshot(state)).model_dump(mode="json")
        assert snapshot["active_queue_item"]["user_content_parts"] == expected
        join = await server.sio.handlers["/"]["join_chat"]("second-client", {"chat_id": "attachment-chat"})
        assert join["active_queue_item"]["user_content_parts"] == expected
        assert join["snapshot"]["active_queue_item"]["user_content_parts"] == expected
        release_second.set()
        await asyncio.wait_for(terminal.wait(), 10)
        state = await server.stream_store.load("attachment-chat")
        assert state.active_queue_item["user_content_parts"] == expected
    finally:
        release_first.set()
        release_second.set()
        await server.close()
