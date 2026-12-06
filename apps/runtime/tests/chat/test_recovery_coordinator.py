import asyncio

import pytest
from local_runtime.chat.recovery_coordinator import RecoveryCoordinator
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore


def checkpoint(chat_id="chat-1"):
    return RecoveryCheckpoint(
        request_id="request-1",
        chat_id=chat_id,
        workspace_id="workspace-1",
        user_message_id="user-1",
        llm_id="model-1",
        history_revision="revision-1",
        state="waiting_for_connection",
        attempts=2,
        endpoint="https://model.invalid/v1/chat/completions",
        payload={"messages": []},
    )


async def valid(_):
    return True


@pytest.mark.asyncio
async def test_shared_endpoint_is_probed_once_per_scan_and_rechecked_after_reconnect(tmp_path):
    store = RecoveryStore(tmp_path)
    for index in range(8):
        await store.create(checkpoint(f"chat-{index}"))
    probes = []
    resumed = set()
    online = False

    async def probe(endpoint):
        probes.append(endpoint)
        return online

    async def resume(record):
        resumed.add(record.chat_id)
        await store.update(record.chat_id, record.request_id, state="completed")

    coordinator = RecoveryCoordinator(store, resume=resume, validate=valid, probe=probe)
    try:
        await coordinator.tick()
        assert len(probes) == 1
        assert resumed == set()
        assert all(record.attempts == 2 for record in await store.pending())
        online = True
        await coordinator.tick()
        assert len(probes) == 2
        assert resumed == {f"chat-{index}" for index in range(8)}
    finally:
        await coordinator.close()


@pytest.mark.asyncio
async def test_offline_wait_does_not_spend_attempts_and_duplicate_wakes_resume_once(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    online = False
    resumed = []
    entered = asyncio.Event()
    release = asyncio.Event()

    async def probe(endpoint):
        assert endpoint == "https://model.invalid/v1/chat/completions"
        return online

    async def resume(record):
        resumed.append(record.request_id)
        entered.set()
        await release.wait()
        await store.update(record.chat_id, record.request_id, state="completed")

    coordinator = RecoveryCoordinator(store, resume=resume, validate=valid, probe=probe)
    await coordinator.tick()
    assert resumed == []
    assert (await store.get("chat-1")).attempts == 2
    online = True
    await asyncio.gather(*(coordinator.tick() for _ in range(10)))
    await asyncio.wait_for(entered.wait(), 2)
    assert resumed == ["request-1"]
    release.set()
    await coordinator.close()


@pytest.mark.asyncio
async def test_stale_history_is_superseded_without_probe_or_send(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())

    async def invalid(_):
        return False

    async def unexpected(_):
        pytest.fail("Stale history must never probe or resume")

    coordinator = RecoveryCoordinator(store, resume=unexpected, validate=invalid, probe=unexpected)
    await coordinator.tick()
    assert (await store.get("chat-1")).state == "superseded"
    await coordinator.close()


@pytest.mark.asyncio
async def test_runtime_startup_recovers_without_a_ui_but_never_replays_tool_boundary(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.claim("chat-1", "request-1", "dead-runtime")
    unsafe = checkpoint("chat-2").model_copy(update={"state": "model_completed"})
    await store.create(unsafe)
    resumed = []
    finished = asyncio.Event()

    async def resume(record):
        resumed.append(record.chat_id)
        await store.update(record.chat_id, record.request_id, state="completed")
        finished.set()

    coordinator = RecoveryCoordinator(
        store, resume=resume, validate=valid, probe=valid, interval=0.01
    )
    await coordinator.start()
    try:
        await asyncio.wait_for(finished.wait(), 2)
        assert resumed == ["chat-1"]
        assert (await store.get("chat-1")).attempts == 2
        assert (await store.get("chat-2")).state == "model_completed"
    finally:
        await coordinator.close()


@pytest.mark.asyncio
async def test_closing_coordinator_preserves_pending_work_for_next_runtime(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    started = asyncio.Event()

    async def resume(record):
        started.set()
        await asyncio.Event().wait()

    coordinator = RecoveryCoordinator(store, resume=resume, validate=valid, probe=valid)
    await coordinator.start()
    await asyncio.wait_for(started.wait(), 2)
    await coordinator.close()
    record = await store.get("chat-1")
    assert record.recoverable
    assert record.attempts == 2


@pytest.mark.asyncio
async def test_recovery_stream_is_runtime_owned_and_retains_snapshot_without_client(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from local_runtime.main import RuntimeSocketIOServer
    from cairnly_sdk.client.session import InMemoryStreamSessionStore

    entered = asyncio.Event()
    release = asyncio.Event()

    async def resume(record):
        yield {"type": "model_request_reset", "content": "before tool", "content_parts": []}
        entered.set()
        await release.wait()
        yield {"type": "text_delta", "text": " after reconnect"}
        yield {"type": "done"}

    server = RuntimeSocketIOServer()
    server.stream_store = InMemoryStreamSessionStore()
    server.manager = SimpleNamespace(
        resume_model_request=resume, holding_new_turns=False,
    )
    # Queue admission is covered by the integration tests; this unit owns
    # recovery stream lifetime and must not fake the manager's persistence API.
    server._start_next_queued_prompt = AsyncMock(return_value=False)
    task = asyncio.create_task(server.resume_model_request(checkpoint()))
    await asyncio.wait_for(entered.wait(), 2)
    try:
        assert server._active_chats["chat-1"] is task
        snapshot = await server.stream_store.load("chat-1")
        assert snapshot.assistant_content == "before tool"
        assert snapshot.user_message_id == "user-1"
        assert snapshot.prompt_committed
        release.set()
        await task
        snapshot = await server.stream_store.load("chat-1")
        assert snapshot.assistant_content == "before tool after reconnect"
        assert snapshot.status == "done"
        assert "chat-1" not in server._active_chats
        server._start_next_queued_prompt.assert_awaited_once_with('', 'chat-1')
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await server.close()


@pytest.mark.asyncio
async def test_offline_restart_replaces_interrupted_snapshot_with_waiting_checkpoint(tmp_path):
    from types import SimpleNamespace

    from local_runtime.main import RuntimeSocketIOServer
    from local_runtime.persistence.sql.stream_session_store import SqliteStreamSessionStore
    from cairnly_sdk.client.session import StreamSessionState

    path = tmp_path / "streams.db"
    streams = await SqliteStreamSessionStore.open(path)
    await streams.create(StreamSessionState(
        chat_id="chat-1", user_message_id="user-1", assistant_content="failed partial",
    ))
    await streams.close()
    streams = await SqliteStreamSessionStore.open(path)
    assert (await streams.load("chat-1")).status == "error"
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    server = RuntimeSocketIOServer()
    server.stream_store = streams
    server.manager = SimpleNamespace(recovery_store=store, validate_model_recovery=valid)

    async def offline(_):
        return False

    async def unexpected(_):
        pytest.fail("Offline recovery must not send a model request")

    coordinator = RecoveryCoordinator(
        store, resume=unexpected, validate=valid, probe=offline,
        waiting=server.publish_model_recovery_waiting,
    )
    try:
        await coordinator.tick()
        snapshot = await streams.load("chat-1")
        assert snapshot.status == "streaming"
        assert snapshot.error is None
        assert snapshot.assistant_content == ""
        assert snapshot.user_message_id == "user-1"
        assert snapshot.recovery_status["status"] == "waiting_for_connection"
        assert (await store.get("chat-1")).attempts == 2
        await coordinator.tick()
        assert (await streams.load("chat-1")).stream_id == snapshot.stream_id
    finally:
        await coordinator.close()
        await server.close()
        await streams.close()
