"""Durable steering transfers, replay identity, and attachment recovery."""

import pytest
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore
from sqlalchemy import event
from cairnly_sdk.client.ws_protocol import PromptMessage


async def test_unchanged_queue_is_read_once_and_mutations_are_visible(tmp_session_factory):
    await SqliteChatStore(tmp_session_factory).create_chat(user_id="user", chat_id="chat")
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    engine = tmp_session_factory.kw["bind"].sync_engine
    reads = []

    def observe(_connection, _cursor, statement, *_args):
        if statement.startswith("SELECT") and "FROM steering_queue" in statement:
            reads.append(statement)

    event.listen(engine, "before_cursor_execute", observe)
    try:
        assert await queue.rows("chat") == []
        assert await queue.rows("chat") == []
        assert await queue.rows("chat") == []
        assert len(reads) == 1
        inserted = await queue.enqueue(PromptMessage(chat_id="chat", prompt="new input"), source="user")
        [row] = await queue.rows("chat")
        assert row.id == inserted["steering_id"] and row.state == "pending"
        await queue.mark_applied("chat", [row.id])
        [row] = await queue.rows("chat")
        assert row.state == "applied"
        await queue.acknowledge("chat", [row.id])
        assert await queue.rows("chat") == []
        await queue.enqueue(PromptMessage(chat_id="chat", prompt="reject me"), source="user")
        [row] = await queue.rows("chat")
        await queue.mark_failed("chat", row.id)
        assert await queue.rows("chat") == []
        assert await SqliteSteeringQueueStore(tmp_session_factory).rows("chat") == []
    finally:
        event.remove(engine, "before_cursor_execute", observe)


async def test_transfer_is_chat_scoped_durable_and_keeps_remaining_fifo(tmp_session_factory):
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user", chat_id="chat-1")
    await chats.create_chat(user_id="user", chat_id="chat-2")
    fifo = SqlitePromptQueueStore(tmp_session_factory)
    first = await fifo.enqueue(PromptMessage(chat_id="chat-1", prompt="first"))
    steered = await fifo.enqueue(PromptMessage(chat_id="chat-1", prompt="steer this"))
    last = await fifo.enqueue(PromptMessage(chat_id="chat-1", prompt="last"))
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    assert not await queue.promote("chat-2", steered.queue_id)
    assert await queue.promote("chat-1", steered.queue_id)
    # Retry a lost acknowledgement, including after Runtime restart.
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    assert await queue.promote("chat-1", steered.queue_id)
    assert [item.queue_id for item in await fifo.list("chat-1")] == [first.queue_id, last.queue_id]
    [pending] = await queue.list("chat-1")
    assert pending["prompt"] == "steer this" and pending["source"] == "user"
    await queue.mark_applied("chat-1", [pending["steering_id"]])
    [applied] = await queue.list("chat-1")
    assert applied["message"]["content"] == "steer this"
    assert applied["message"]["metadata"]["kind"] == "steered"
    await queue.acknowledge("chat-1", [pending["steering_id"]])
    assert await queue.list("chat-1") == []
    assert await queue.promote("chat-1", steered.queue_id)
    assert await queue.list("chat-1") == []


async def test_watcher_delivery_identity_survives_acknowledgement_and_restart(tmp_session_factory):
    await SqliteChatStore(tmp_session_factory).create_chat(user_id="user", chat_id="chat")
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    update = PromptMessage(
        chat_id="chat",
        prompt="private XML",
        runtime_event={
            "kind": "task_notification",
            "event_id": "task-event",
            "summary": "Task completed.",
        },
    )
    first = await queue.enqueue(update)
    assert first["prompt"] == "Task completed."
    await queue.acknowledge("chat", [first["steering_id"]])
    reopened = SqliteSteeringQueueStore(tmp_session_factory)
    assert (await reopened.enqueue(update))["steering_id"] == first["steering_id"]
    assert await reopened.list("chat") == []
    with pytest.raises(ValueError, match="different content"):
        await reopened.enqueue(update.model_copy(update={"prompt": "different data"}))


async def test_a_claimed_fifo_item_cannot_be_steered(tmp_session_factory):
    await SqliteChatStore(tmp_session_factory).create_chat(user_id="user", chat_id="chat")
    fifo = SqlitePromptQueueStore(tmp_session_factory)
    item = await fifo.enqueue(PromptMessage(chat_id="chat", prompt="starting"))
    await fifo.claim_next("chat", "stream")
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    assert not await queue.promote("chat", item.queue_id)
    assert await queue.list("chat") == []
    assert (await fifo.get_claimed("chat")).queue_id == item.queue_id


async def test_failed_steering_is_inert_after_restart_and_lost_acknowledgement(tmp_session_factory):
    await SqliteChatStore(tmp_session_factory).create_chat(user_id="user", chat_id="chat")
    fifo = SqlitePromptQueueStore(tmp_session_factory)
    item = await fifo.enqueue(PromptMessage(chat_id="chat", prompt="invalid attachment"))
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    assert await queue.promote("chat", item.queue_id)
    [row] = await queue.rows("chat")
    await queue.mark_failed("chat", row.id)
    reopened = SqliteSteeringQueueStore(tmp_session_factory)
    assert await reopened.promote("chat", item.queue_id)
    assert await reopened.rows("chat") == []
    assert await reopened.pending_chats() == []


async def test_failed_prepared_steering_is_not_attachment_acceptance(tmp_session_factory, tmp_path):
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore

    workspace = await WorkspaceStore(tmp_session_factory).upsert(str(tmp_path))
    await SqliteChatStore(tmp_session_factory).create_chat(user_id='user', chat_id='chat', workspace_id=workspace.id)
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    await queue.enqueue(PromptMessage(chat_id='chat', prompt='Input'), source='user')
    [row] = await queue.rows('chat')
    await queue.prepare_content(row, [{'type': 'scratch_ref', 'ref_id': 'ref_input'}])
    assert await queue.has_prepared_input(workspace.id, 'chat', row.id)
    await queue.mark_failed('chat', row.id)
    reopened = SqliteSteeringQueueStore(tmp_session_factory)
    assert not await reopened.has_prepared_input(workspace.id, 'chat', row.id)


async def test_a_steered_message_keeps_its_attachments_in_the_queue_view(tmp_session_factory):
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user", chat_id="chat")
    fifo = SqlitePromptQueueStore(tmp_session_factory)
    refs = [{"scratch_type": "file", "ref_id": "ref_steerview1"}]
    queued = await fifo.enqueue(PromptMessage(
        chat_id="chat", prompt="Inspect scratch:file:ref_steerview1",
        scratch_draft_id="draft_steerview1", scratch_refs=refs,
    ))
    queue = SqliteSteeringQueueStore(tmp_session_factory)
    assert await queue.promote("chat", queued.queue_id)
    await queue.enqueue(PromptMessage(chat_id="chat", prompt="plain"), source="user")
    attached, plain = await queue.list("chat")
    # Clients render the attachments before the message reaches the transcript.
    assert attached["scratch_draft_id"] == "draft_steerview1"
    assert attached["scratch_refs"] == refs
    assert "scratch_refs" not in plain and "scratch_draft_id" not in plain
    await queue.mark_applied("chat", [attached["steering_id"]])
    applied = next(item for item in await queue.list("chat") if item["state"] == "applied")
    assert applied["scratch_refs"] == refs
