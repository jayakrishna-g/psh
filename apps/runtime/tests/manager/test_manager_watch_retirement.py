"""Explicit queue removal retires watches without losing durable late outcomes."""

from __future__ import annotations

import asyncio
import json
import socket
from types import SimpleNamespace

import pytest
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.manager.events import ManagerWorkerEvents
from local_runtime.persistence.sql.models import RuntimeMetadataModel
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import event, select
from tests.manager import test_manager_worker_controls as fixtures
from cairnly_sdk.client.session import StreamSessionState, StreamStatus
from cairnly_sdk.client.ws_protocol import PromptMessage

pytestmark = pytest.mark.asyncio
USER = "test-user"
runtime = fixtures.runtime
configured = fixtures.configured


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    def deny_network(*_args, **_kwargs):
        raise AssertionError("Watch retirement tests must not access the network")

    monkeypatch.setattr(socket.socket, "connect", deny_network)


@pytest.fixture
async def dispatcher(configured, runtime):
    service, _manager, _workspace, worker = configured
    queue = SqlitePromptQueueStore(runtime.session_factory)
    server = RuntimeSocketIOServer(prompt_queue_store=queue)
    server.manager = runtime
    service.controls.bind(server)
    yield server, queue, worker["chat_id"]
    server._active_chats.clear()
    await server.close()


async def test_sdk_queue_without_runtime_hook_can_initialize_and_remove(configured, runtime):
    _service, _manager, _workspace, worker = configured
    store = SqlitePromptQueueStore(runtime.session_factory)
    # Expose only the SDK queue protocol, backed by real durable queue methods.
    sdk_queue = SimpleNamespace(**{name: getattr(store, name) for name in (
        "enqueue", "list", "remove", "claim_next", "release_claim", "complete_claim", "get_claimed", "list_claimed",
    )})
    item = await sdk_queue.enqueue(PromptMessage(chat_id=worker["chat_id"], prompt="SDK queue input"))
    server = RuntimeSocketIOServer(prompt_queue_store=sdk_queue)
    try:
        handler = server.sio.handlers["/"]["remove_queued_prompt"]
        assert await handler("test-client", {"chat_id": worker["chat_id"], "queue_id": item.queue_id}) == {"removed": True}
        assert await store.list(worker["chat_id"]) == []
    finally:
        await server.close()


async def dispatch(service, server, queue, chat_id, prompt="Assignment"):
    server._active_chats[chat_id] = asyncio.current_task()
    try:
        ack = await service.send_message(USER, chat_id, prompt, delivery="queue")
        assert ack["accepted"] and ack["disposition"] == "queued"
        return next(item for item in await queue.list(chat_id) if item.submission_id == ack["submission_id"])
    finally:
        server._active_chats.clear()


async def watched(events, chat_id):
    return [watch["submission_id"] for _key, watch in await events._rows("manager-dispatch-watch:" + chat_id + ":")]


async def finish(runtime, workspace_id, chat_id):
    ids = await runtime.message_store.append_model_messages(
        workspace_id=workspace_id, chat_id=chat_id,
        messages=[ModelResponse(parts=[TextPart("Late result")])],
    )
    await runtime.message_store.append_turn_meta(
        workspace_id=workspace_id, chat_id=chat_id, mode="append", llm_id="test-model",
        committed_msg_id=ids[-1], ui_meta={"content": "Late result", "finish_reason": "stop"},
    )


async def test_desktop_removal_retires_only_the_removed_dispatch(configured, dispatcher):
    service, _manager, _workspace, _worker = configured
    server, queue, chat_id = dispatcher
    removed = await dispatch(service, server, queue, chat_id, "Remove this")
    retained = await dispatch(service, server, queue, chat_id, "Keep this")
    handler = server.sio.handlers["/"]["remove_queued_prompt"]
    assert await handler("test-client", {"chat_id": chat_id, "queue_id": removed.queue_id}) == {"removed": True}
    restarted = ManagerWorkerEvents(service)
    await restarted.recover()
    assert await watched(restarted, chat_id) == [retained.submission_id]
    assert [item.submission_id for item in await queue.list(chat_id)] == [retained.submission_id]
    assert await restarted._rows("manager-worker-feedback:") == []


async def test_external_stop_retires_watch_and_preserves_external_retry_tombstone(configured, dispatcher):
    service, _manager, _workspace, _worker = configured
    server, queue, chat_id = dispatcher
    message = PromptMessage(chat_id=chat_id, queue_id="external:om_retirement", submission_id="sub_external_watch_retirement", prompt="Cancel this")
    await service.worker_events.watch(USER, chat_id, message.submission_id)
    await queue.enqueue(message)
    assert await server.control_external_prompt(chat_id, message.submission_id, "stop") == {"status": "removed"}
    assert await queue.list(chat_id) == []
    assert await queue.was_removed(chat_id, message.submission_id)
    assert await server.external_prompts._previous_outcome(message) == "removed"
    assert await watched(ManagerWorkerEvents(service), chat_id) == []
    assert not await queue.remove(chat_id, message.queue_id)


async def test_recovery_retires_only_a_durably_removed_legacy_submission(configured, runtime):
    service, _manager, _workspace, worker = configured
    chat_id = worker["chat_id"]
    message = PromptMessage(chat_id=chat_id, queue_id="external:om_legacy_removal", submission_id="sub_external_legacy_removed_watch", prompt="Removed before hook")
    await service.worker_events.watch(USER, chat_id, message.submission_id)
    await service.worker_events.watch(USER, chat_id, "sub_unknown_admission_kept")
    legacy_queue = SqlitePromptQueueStore(runtime.session_factory)
    await legacy_queue.enqueue(message)
    assert await legacy_queue.remove(chat_id, message.queue_id)
    restarted = ManagerWorkerEvents(service)
    await restarted.recover()
    assert await watched(restarted, chat_id) == ["sub_unknown_admission_kept"]
    assert await legacy_queue.was_removed(chat_id, message.submission_id)
    assert await restarted._rows("manager-worker-feedback:") == []


async def test_permanent_purge_retires_watch_but_archive_preserves_it(configured, runtime):
    service, _manager, workspace, worker = configured
    chat_id = worker["chat_id"]
    await service.worker_events.watch(USER, chat_id, "sub_watch_waiting_for_history")
    other = await service.create_chat(USER, workspace["id"], title="Still owned")
    await service.worker_events.watch(USER, other["chat_id"], "sub_watch_other_active_chat")
    await service.archive_chat(USER, chat_id)
    restarted = ManagerWorkerEvents(service)
    await restarted.recover()
    assert await watched(restarted, chat_id) == ["sub_watch_waiting_for_history"]
    await runtime.chat_repository.purge_chat(chat_id, user_id=USER)
    await restarted.recover()
    assert await watched(restarted, chat_id) == []
    assert await watched(restarted, other["chat_id"]) == ["sub_watch_other_active_chat"]


@pytest.mark.parametrize("queue_id", ["queue_transaction_probe", "external:om_transaction_probe"])
async def test_removal_and_watch_retirement_rollback_together(configured, dispatcher, runtime, queue_id):
    service, _manager, _workspace, _worker = configured
    _server, queue, chat_id = dispatcher
    message = PromptMessage(chat_id=chat_id, queue_id=queue_id, submission_id="sub_watch_transaction_probe", prompt="Retain on failure")
    await service.worker_events.watch(USER, chat_id, message.submission_id)
    await queue.enqueue(message)
    engine = runtime.session_factory.kw["bind"].sync_engine

    def fail_retirement(_connection, _cursor, _statement, _parameters, context, _many):
        statement = context.compiled.statement if context.compiled is not None else None
        if getattr(statement, "is_delete", False) and statement.table.name == "runtime_metadata":
            raise RuntimeError("Watch retirement storage failed")

    event.listen(engine, "before_cursor_execute", fail_retirement)
    try:
        with pytest.raises(RuntimeError, match="retirement storage failed"):
            await queue.remove(chat_id, queue_id)
    finally:
        event.remove(engine, "before_cursor_execute", fail_retirement)
    assert [item.submission_id for item in await queue.list(chat_id)] == [message.submission_id]
    assert await watched(service.worker_events, chat_id) == [message.submission_id]
    assert not await queue.was_removed(chat_id, message.submission_id)


@pytest.mark.parametrize("queue_id", ["queue_starting_race", "external:om_starting_race"])
async def test_claim_winning_removal_race_keeps_its_watch(configured, dispatcher, runtime, queue_id):
    service, _manager, _workspace, _worker = configured
    _server, queue, chat_id = dispatcher
    message = PromptMessage(chat_id=chat_id, queue_id=queue_id, submission_id="sub_watch_claim_wins_race", prompt="Already starting")
    await service.worker_events.watch(USER, chat_id, message.submission_id)
    await queue.enqueue(message)
    engine = runtime.session_factory.kw["bind"].sync_engine

    def claim_before_removal(_connection, cursor, _statement, _parameters, context, _many):
        statement = context.compiled.statement if context.compiled is not None else None
        if (getattr(statement, "is_delete", False) or getattr(statement, "is_update", False)) and statement.table.name == "prompt_queue":
            # Move the real row at the final guarded-DML boundary, after any
            # payload read a removal hook needs. The queued-state guard must win.
            cursor.execute("UPDATE prompt_queue SET state = 'starting' WHERE id = ?", (queue_id,))

    event.listen(engine, "before_cursor_execute", claim_before_removal)
    try:
        assert await queue.remove(chat_id, queue_id) is False
    finally:
        event.remove(engine, "before_cursor_execute", claim_before_removal)
    assert (await queue.get_claimed(chat_id)).submission_id == message.submission_id
    assert await watched(service.worker_events, chat_id) == [message.submission_id]


@pytest.mark.parametrize("queue_id", ["queue_replaced_input", "external:om_replaced_input"])
async def test_replaced_input_cannot_retire_the_previous_dispatch_watch(configured, dispatcher, runtime, queue_id):
    service, _manager, _workspace, _worker = configured
    _server, queue, chat_id = dispatcher
    previous = PromptMessage(chat_id=chat_id, queue_id=queue_id, submission_id="sub_watch_previous_input_0001", prompt="Previous")
    replacement = PromptMessage(chat_id=chat_id, queue_id=queue_id, submission_id="sub_watch_replaced_input_0002", prompt="Replacement")
    for message in (previous, replacement):
        await service.worker_events.watch(USER, chat_id, message.submission_id)
    await queue.enqueue(previous)
    payload = replacement.model_dump(mode="json")
    payload["submission_payload_hash"] = replacement.submission_payload_hash()
    engine = runtime.session_factory.kw["bind"].sync_engine

    def replace_before_removal(_connection, cursor, _statement, _parameters, context, _many):
        statement = context.compiled.statement if context.compiled is not None else None
        if (getattr(statement, "is_delete", False) or getattr(statement, "is_update", False)) and statement.table.name == "prompt_queue":
            cursor.execute("UPDATE prompt_queue SET payload = ? WHERE id = ?", (json.dumps(payload), queue_id))

    event.listen(engine, "before_cursor_execute", replace_before_removal)
    try:
        assert await queue.remove(chat_id, queue_id) is False
    finally:
        event.remove(engine, "before_cursor_execute", replace_before_removal)
    assert [item.submission_id for item in await queue.list(chat_id)] == [replacement.submission_id]
    assert set(await watched(service.worker_events, chat_id)) == {previous.submission_id, replacement.submission_id}


async def test_absent_queue_and_history_do_not_retire_an_uncertain_dispatch(configured, runtime, monkeypatch):
    service, _manager, workspace, worker = configured
    chat_id, submission_id = worker["chat_id"], "sub_watch_late_admission_0001"
    await service.worker_events.watch(USER, chat_id, submission_id)
    async with runtime.session_factory() as session:
        [row] = (await session.scalars(select(RuntimeMetadataModel).where(
            RuntimeMetadataModel.key.startswith("manager-dispatch-watch:" + chat_id + ":", autoescape=True),
        ))).all()
        row.updated_at = "2000-01-01T00:00:00+00:00"
        await session.commit()
    restarted = ManagerWorkerEvents(service)
    await restarted.recover()
    assert await watched(restarted, chat_id) == [submission_id]
    with monkeypatch.context() as temporary:
        async def unavailable(_chat_id):
            raise KeyError("Chat lookup temporarily unavailable")

        temporary.setattr(runtime.store, "get_chat_by_id", unavailable)
        await restarted.recover()
    assert await watched(restarted, chat_id) == [submission_id]
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=chat_id, content="Late admission", ui_meta={"submission_id": submission_id},
    )
    await restarted.recover()
    assert await watched(restarted, chat_id) == [submission_id]
    await finish(runtime, workspace["id"], chat_id)
    await restarted.recover()
    assert await watched(restarted, chat_id) == []
    [(_key, outcome)] = await restarted._rows("manager-worker-feedback:")
    assert "Late result" in outcome["prompt"]


async def test_archived_project_and_committed_claim_still_report_late_completion(configured, dispatcher, runtime):
    service, _manager, workspace, _worker = configured
    server, queue, chat_id = dispatcher
    item = await dispatch(service, server, queue, chat_id)
    await service.sync_workspace_archive(USER, workspace["id"], archived=True, stop_workers=True)
    restarted = ManagerWorkerEvents(service)
    await restarted.recover()
    assert await watched(restarted, chat_id) == [item.submission_id]
    assert [entry.queue_id for entry in await queue.list(chat_id)] == [item.queue_id]
    await service.sync_workspace_archive(USER, workspace["id"], archived=False)
    await queue.claim_next(chat_id, "late-stream")
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=chat_id, content="Restored assignment",
        ui_meta={"queue_id": item.queue_id, "submission_id": item.submission_id},
    )
    assert await queue.complete_claim(chat_id, item.queue_id)
    await restarted.recover()
    assert await watched(restarted, chat_id) == [item.submission_id]
    await finish(runtime, workspace["id"], chat_id)
    await restarted.recover()
    await restarted.recover()
    assert await watched(restarted, chat_id) == []
    assert len(await restarted._rows("manager-worker-feedback:")) == 1


async def test_steered_dispatch_keeps_watch_until_its_delivery_completes(configured, dispatcher, runtime):
    service, _manager, _workspace, _worker = configured
    server, queue, chat_id = dispatcher
    item = await dispatch(service, server, queue, chat_id)
    assert await runtime.steering_queue.promote(chat_id, item.queue_id)
    assert await queue.list(chat_id) == []
    assert await queue.remove(chat_id, item.queue_id) is False
    [steered] = await runtime.steering_queue.list(chat_id)
    state = StreamSessionState(chat_id=chat_id, submission_id="original-stream-submission", status=StreamStatus.done)
    restarted = ManagerWorkerEvents(service)
    assert await restarted.observe(state, "done", {}) is False
    assert await watched(restarted, chat_id) == [item.submission_id]
    await runtime.steering_queue.mark_applied(chat_id, [steered["steering_id"]])
    assert await restarted.observe(state, "done", {}) is False
    assert await watched(restarted, chat_id) == [item.submission_id]
    await runtime.steering_queue.acknowledge(chat_id, [steered["steering_id"]])
    assert await restarted.observe(state, "done", {})
    assert await watched(restarted, chat_id) == []


@pytest.mark.parametrize("queue_id", ["queue_no_watch", "external:om_no_watch"])
async def test_unwatched_removals_keep_normal_queue_behavior(dispatcher, queue_id):
    _server, queue, chat_id = dispatcher
    await queue.enqueue(PromptMessage(chat_id=chat_id, queue_id=queue_id, submission_id="sub_unwatched_remove_0001", prompt="Ordinary message"))
    assert await queue.remove(chat_id, queue_id)
    assert await queue.list(chat_id) == []
    assert await queue.was_removed(chat_id, "sub_unwatched_remove_0001") is queue_id.startswith("external:")
