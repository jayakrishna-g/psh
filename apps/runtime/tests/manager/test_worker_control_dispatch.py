"""Worker controls use real Runtime ownership, goal storage and durable queues."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from local_runtime.chat.goal.models import DEFAULT_MAX_ROUNDS
from local_runtime.harness.tools._elicitation import elicit
from local_runtime.manager.context import observation_only
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.persistence.sql.stream_session_store import (
    CachedStreamSessionStore,
    SqliteStreamSessionStore,
)
from local_runtime.runtime.socket_server import RuntimeSocketIOServer
from tests.manager import test_manager_service as fixtures
from cairnly_sdk.client.session import (
    PendingInteraction,
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
)
from cairnly_sdk.mcp.elicitation import _current_elicitation_emitter

runtime = fixtures.runtime
USER = "test-user"
SUBMISSION = "sub_manager_control_0123456789abcdef"


@pytest.fixture
async def world(runtime, tmp_path):
    from local_runtime.manager.controls import WorkerControls

    service = runtime.manager_thread
    await service.configure(USER, enabled=True)
    manager = await service.ensure_session(USER, llm_id="test-model")
    project = await service.create_workspace(USER, str(tmp_path / "project"))
    worker = await service.create_chat(USER, project["id"], title="Worker")
    stream_path = tmp_path / "stream-sessions.db"
    stream_store = CachedStreamSessionStore(await SqliteStreamSessionStore.open(stream_path))
    stores = [stream_store]
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(runtime.session_factory))
    server.stream_store = stream_store
    server.manager = runtime
    events = []

    class Socket:
        async def emit(self, kind, payload, **_kwargs):
            events.append((kind, payload))

        def start_background_task(self, callback, *args):
            return asyncio.create_task(callback(*args))

    server.sio = Socket()
    controls = WorkerControls(service)
    controls.bind(server)
    chat_id = worker["chat_id"]
    server._active_chats[chat_id] = None
    await server.stream_store.create(StreamSessionState(chat_id=chat_id))
    state = SimpleNamespace(runtime=runtime, service=service, server=server, controls=controls,
                            chat_id=chat_id, workspace_id=project["id"], manager_id=manager["chat_id"], events=events,
                            stream_path=stream_path, stream_stores=stores)
    yield state
    server._active_chats.pop(chat_id, None)
    await server.close()
    for store in stores:
        await store.close()


@pytest.mark.parametrize("delivery", ["auto", "queue", "steer"])
async def test_active_worker_uses_normal_queue_or_atomic_steering(world, delivery):
    result = await world.controls.send(USER, world.chat_id, "Use the reviewed API", submission_id=SUBMISSION, delivery=delivery)
    assert result["accepted"] is True and result["submission_id"] == SUBMISSION
    queued = await world.server.prompt_queue_store.list(world.chat_id)
    steered = await world.runtime.steering_queue.list(world.chat_id)
    if delivery == "queue":
        assert result["delivery"] == "queued"
        assert [item.prompt for item in queued] == ["Use the reviewed API"]
        assert queued[0].submission_id == SUBMISSION
        assert steered == []
    else:
        assert result["delivery"] == "steered"
        assert queued == []
        assert len(steered) == 1
        rows = await world.runtime.steering_queue.rows(world.chat_id)
        assert rows[0].payload["prompt"] == "Use the reviewed API"
        assert rows[0].payload["submission_id"] == SUBMISSION


async def test_duplicate_queue_dispatch_keeps_one_submission(world):
    first = await world.controls.send(USER, world.chat_id, "Review", submission_id=SUBMISSION, delivery="queue")
    again = await world.controls.send(USER, world.chat_id, "Review", submission_id=SUBMISSION, delivery="queue")
    assert first["accepted"] and again["accepted"] and again["duplicate"]
    assert len(await world.server.prompt_queue_store.list(world.chat_id)) == 1


async def test_idle_worker_starts_through_existing_transport_without_waiting_for_completion(world, monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()

    async def run_prompt(chat_id, **kwargs):
        entered.set()
        yield {"type": "prompt_committed", "user_message_id": "user-controlled"}
        await release.wait()
        yield {"type": "text_delta", "text": "Finished"}
        yield {"type": "done"}

    monkeypatch.setattr(world.runtime, "run_prompt", run_prompt)
    world.server._active_chats.pop(world.chat_id)
    await world.server.stream_store.save(StreamSessionState(chat_id=world.chat_id, status=StreamStatus.done))
    try:
        result = await asyncio.wait_for(world.controls.send(
            USER, world.chat_id, "Review", submission_id=SUBMISSION,
        ), 10)
        assert result["accepted"] and result["delivery"] in {"started", "queued"}
        await asyncio.wait_for(entered.wait(), 10)
        assert not release.is_set()
    finally:
        release.set()


@pytest.mark.parametrize("operation", ["send", "answer", "start_goal"])
async def test_observation_blocks_each_control_at_invocation(world, operation):
    token = observation_only.set(True)
    try:
        with pytest.raises(PermissionError, match="read-only"):
            if operation == "send":
                await world.controls.send(USER, world.chat_id, "work", submission_id=SUBMISSION)
            elif operation == "answer":
                await world.controls.answer(USER, world.chat_id, "pending", {"choice": "A"})
            else:
                await world.controls.start_goal(USER, world.chat_id, "Tests pass", submission_id=SUBMISSION)
    finally:
        observation_only.reset(token)
    assert await world.runtime.get_goal(world.chat_id) is None
    assert await world.server.prompt_queue_store.list(world.chat_id) == []


@pytest.mark.parametrize("case", ["foreign", "archived", "archived-workspace", "manager"])
async def test_worker_controls_refuse_unowned_inactive_or_manager_targets(world, case):
    chat_id = world.chat_id
    if case == "foreign":
        chat_id = (await world.runtime.store.create_chat(user_id="other-user", workspace_id=world.workspace_id)).chat_id
    elif case == "archived":
        await world.runtime.store.update_chat(chat_id, USER, status="archived")
    elif case == "archived-workspace":
        from local_runtime.manager.archives import write_state
        row = await world.runtime.workspace_store.get(world.workspace_id)
        await write_state(world.service, USER, row, True)
    else:
        chat_id = world.manager_id
    with pytest.raises(PermissionError):
        await world.controls.send(USER, chat_id, "Do work", submission_id=SUBMISSION)
    with pytest.raises(PermissionError):
        await world.controls.start_goal(USER, chat_id, "Tests pass", submission_id=SUBMISSION)


async def test_archive_after_admission_cannot_promote_the_durable_input(world):
    original = world.server.submit_managed_prompt

    async def submit(*args):
        ack = await original(*args)
        await world.runtime.store.update_chat(world.chat_id, USER, status="archived")
        return ack

    world.server.submit_managed_prompt = submit
    world.controls.bind(world.server)
    result = await world.controls.send(USER, world.chat_id, "Review", submission_id=SUBMISSION, delivery="steer")
    assert result["accepted"] is True, "A post-admission refusal cannot discard the accepted submission identity"
    assert result["delivery"] == "queued"
    assert result["steering"]["steered"] is False
    assert await world.runtime.steering_queue.list(world.chat_id) == []


@pytest.mark.parametrize("limits", [{}, {"max_rounds": 3, "max_tokens": 1200}])
async def test_start_goal_uses_standard_record_limits_then_dispatches_condition(world, limits):
    result = await world.controls.start_goal(USER, world.chat_id, "All requested tests pass", submission_id=SUBMISSION, delivery="queue", **limits)
    goal = await world.runtime.get_goal(world.chat_id)
    assert goal.objective == "All requested tests pass"
    assert goal.max_rounds == limits.get("max_rounds", DEFAULT_MAX_ROUNDS)
    assert goal.max_tokens == limits.get("max_tokens")
    assert result["accepted"] and result["submission_id"] == SUBMISSION
    assert result["goal"]["id"] == goal.id
    assert goal.id.startswith("goal_") and goal.rounds == 0
    assert [item.prompt for item in await world.server.prompt_queue_store.list(world.chat_id)] == ["All requested tests pass"]


async def test_invalid_goal_limits_cannot_create_a_record_or_dispatch(world):
    with pytest.raises(ValueError):
        await world.controls.start_goal(USER, world.chat_id, "Tests pass", submission_id=SUBMISSION, max_rounds=0)
    assert await world.runtime.get_goal(world.chat_id) is None
    assert await world.server.prompt_queue_store.list(world.chat_id) == []


async def snapshot(world, kind=PendingInteractionKind.elicitation, request_id="request-current", tool_calls=None):
    state = StreamSessionState(
        chat_id=world.chat_id, user_message_id="user-persisted",
        status=StreamStatus.eliciting if kind == PendingInteractionKind.elicitation else StreamStatus.awaiting_client,
        pending_deferred=PendingInteraction(kind=kind, request_id=request_id, tool_calls=tool_calls or [],
            payload={"elicitation_id": request_id, "server_alias": "fixture", "mode": "form",
                     "message": "Pick one", "requested_schema": {"type": "object"}}),
    )
    await world.server.stream_store.create(state)
    return state


@pytest.mark.parametrize("case", ["missing", "stale", "permission", "mixed", "external"])
async def test_answer_cannot_resolve_stale_ids_or_permission_approvals(world, case):
    if case != "missing":
        kind = PendingInteractionKind.elicitation
        calls = []
        if case in {"permission", "mixed"}:
            kind = PendingInteractionKind.approval
            calls = [{"tool_call_id": "execute-1", "tool_name": "execute", "args": {"command": "write"}}]
            if case == "mixed":
                calls.append({"tool_call_id": "question-1", "tool_name": "ask_user_question", "args": {"questions": ["Pick"]}})
        if case == "external":
            kind = PendingInteractionKind.external_call
        await snapshot(world, kind=kind, tool_calls=calls)
    with pytest.raises(ValueError):
        await world.controls.answer(USER, world.chat_id, "stale" if case == "stale" else "request-current", {"choice": "A"})


async def test_actual_live_elicitation_resolves_through_normal_handler(world):
    # Exercise the real in-process elicitation registry and Socket.IO response.
    world.server._active_chats.pop(world.chat_id)
    await world.server.stream_store.create(StreamSessionState(chat_id=world.chat_id))
    published = asyncio.Event()
    current = {}

    async def emit(request):
        current["request"] = request
        await world.server.emit_to_chat(world.chat_id, "elicitation_request", request.model_dump())
        published.set()

    token = _current_elicitation_emitter.set(emit)
    task = asyncio.create_task(elicit(server_alias="fixture", message="Which date?",
        requested_schema={"type": "object", "properties": {"date": {"type": "string"}}, "required": ["date"]}))
    try:
        await asyncio.wait_for(published.wait(), 10)
        result = await world.controls.answer(USER, world.chat_id, current["request"].elicitation_id, {"date": "Friday"})
        assert result["accepted"] and result["request_id"] == current["request"].elicitation_id
        response = await asyncio.wait_for(task, 2)
        assert response.content == {"date": "Friday"}
    finally:
        _current_elicitation_emitter.reset(token)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_restart_answer_schedules_worker_resume_without_blocking_manager(world, monkeypatch):
    await snapshot(world)
    entered, release = asyncio.Event(), asyncio.Event()

    async def resume(*args, **kwargs):
        entered.set()
        await release.wait()
        yield {"type": "text_delta", "text": "Worker resumed"}
        yield {"type": "done"}

    monkeypatch.setattr(world.runtime, "resume_pending_elicitation", resume)
    world.server._active_chats.pop(world.chat_id)
    try:
        result = await asyncio.wait_for(world.controls.answer(USER, world.chat_id, "request-current", {"choice": "A"}), 10)
        assert result["accepted"] and result["status"] == "scheduled"
        await asyncio.wait_for(entered.wait(), 10)
        assert not release.is_set()
    finally:
        release.set()


async def test_questions_require_exact_call_ids_and_use_answers_only(world, monkeypatch):
    calls = [{"tool_call_id": "question-1", "tool_name": "ask_user_question", "args": {"questions": ["Choose"]}}]
    await snapshot(world, kind=PendingInteractionKind.approval, tool_calls=calls)
    received = []
    done = asyncio.Event()

    async def handle(_sid, msg):
        received.append(msg)
        done.set()

    monkeypatch.setattr(world.server, "handle_approval_response", handle)
    with pytest.raises(ValueError):
        await world.controls.answer(USER, world.chat_id, "request-current", answers={"wrong-call": ["A"]})
    result = await world.controls.answer(USER, world.chat_id, "request-current", answers={"question-1": ["A"]})
    assert result["accepted"]
    await asyncio.wait_for(done.wait(), 10)
    assert received[0].decisions == {}
    assert received[0].answers["question-1"].answers == ["A"]


async def test_unbound_controls_fail_before_goal_mutation(world):
    from local_runtime.manager.controls import WorkerControls
    controls = WorkerControls(world.service)
    assert not controls.is_bound and world.controls.is_bound
    with pytest.raises(RuntimeError, match="dispatcher"):
        await controls.start_goal(USER, world.chat_id, "Tests pass", submission_id=SUBMISSION)
    assert await world.runtime.get_goal(world.chat_id) is None


@pytest.mark.parametrize("case", ["queue-full", "shutdown"])
async def test_rejected_start_goal_pauses_only_new_goal_and_disarms_it(world, case):
    prior = await world.runtime.set_goal(world.chat_id, "Previous condition")
    if case == "queue-full":
        from cairnly_sdk.client.ws_protocol import PromptMessage
        for index in range(20):
            await world.server.prompt_queue_store.enqueue(PromptMessage(
                chat_id=world.chat_id, prompt=f"Queued {index}", enqueue=True,
                submission_id=f"sub_existing_{index:032d}",
            ))
    else:
        world.server._closing = True
    result = await world.controls.start_goal(USER, world.chat_id, "New condition", submission_id=SUBMISSION)
    assert result["accepted"] is False
    current = await world.runtime.get_goal(world.chat_id)
    assert current.id != prior.id and current.objective == "New condition"
    assert current.phase.value == "paused"
    assert world.chat_id not in world.runtime._armed_goals


@pytest.mark.parametrize("race", ["before-cleanup", "during-cas"])
async def test_rejected_goal_dispatch_never_pauses_a_concurrent_replacement(world, monkeypatch, race):
    replacement = {}
    put = world.runtime.goal_store.put

    async def submit(*_args):
        if race == "before-cleanup":
            replacement["goal"] = await world.runtime.set_goal(world.chat_id, "Concurrent replacement")
        return {"accepted": False, "error": "Queue is full", "submission_id": SUBMISSION}

    async def racing_put(chat_id, record, **kwargs):
        if race == "during-cas" and record.phase.value == "paused" and not replacement:
            replacement["goal"] = await world.runtime.set_goal(world.chat_id, "Concurrent replacement")
        return await put(chat_id, record, **kwargs)

    monkeypatch.setattr(world.controls, "_submit", submit)
    monkeypatch.setattr(world.runtime.goal_store, "put", racing_put)
    result = await world.controls.start_goal(USER, world.chat_id, "Attempted goal", submission_id=SUBMISSION)
    assert result["accepted"] is False
    current = await world.runtime.get_goal(world.chat_id)
    assert current.id == replacement["goal"].id and current.phase.value == "active"
    assert world.chat_id in world.runtime._armed_goals


async def test_uncertain_goal_dispatch_returns_needs_review_without_rollback(world, monkeypatch):
    async def uncertain(*_args):
        raise RuntimeError("Admission acknowledgement was lost")

    monkeypatch.setattr(world.controls, "_submit", uncertain)
    result = await world.controls.start_goal(USER, world.chat_id, "Requested goal", submission_id=SUBMISSION)
    assert result["status"] == "needs_review" and result["accepted"] is None
    assert result["submission_id"] == SUBMISSION
    current = await world.runtime.get_goal(world.chat_id)
    assert current.id == result["goal"]["id"] and current.phase.value == "active"
    assert world.chat_id in world.runtime._armed_goals
    assert "acknowledgement" in result["error"]


@pytest.mark.parametrize("content", [{"wrong": "A"}, {"choice": 123}])
async def test_form_answer_validates_current_snapshot_required_fields_and_types(world, content):
    state = await snapshot(world)
    state.pending_deferred.payload["requested_schema"] = {
        "type": "object", "properties": {"choice": {"type": "string"}}, "required": ["choice"],
    }
    await world.server.stream_store.save(state)
    with pytest.raises(ValueError, match="schema"):
        await world.controls.answer(USER, world.chat_id, "request-current", content)


async def test_url_elicitation_cannot_be_accepted_as_simulated_oauth(world):
    state = await snapshot(world)
    state.pending_deferred.payload.update(mode="url", url="https://login.invalid/authorize")
    await world.server.stream_store.save(state)
    with pytest.raises(ValueError, match="URL"):
        await world.controls.answer(USER, world.chat_id, "request-current")


@pytest.mark.parametrize("case", ["no-snapshot", "terminal", "held", "ended"])
async def test_managed_steering_rechecks_current_running_and_stop_state(world, case):
    from cairnly_sdk.client.session import InMemoryStreamSessionStore
    result = await world.controls.send(USER, world.chat_id, "Queued guidance", submission_id=SUBMISSION, delivery="queue")
    queue_id = result["queue_item"]["queue_id"]
    if case == "no-snapshot":
        world.server.stream_store = InMemoryStreamSessionStore()
    elif case == "terminal":
        await world.server.stream_store.save(StreamSessionState(chat_id=world.chat_id, status=StreamStatus.done))
    elif case == "held":
        world.server._held_queues.add(world.chat_id)
    else:
        world.server._active_chats.pop(world.chat_id)
    outcome = await world.server.steer_managed_prompt(world.chat_id, queue_id,
        promotion_scope=lambda: world.controls._worker_scope(USER, world.chat_id))
    assert outcome == {"steered": False, "reason": "queue_held" if case == "held" else "not_running"}
    assert [item.queue_id for item in await world.server.prompt_queue_store.list(world.chat_id)] == [queue_id]
    assert await world.runtime.steering_queue.list(world.chat_id) == []


async def answer_rows(world):
    import json

    from local_runtime.persistence.sql.models import RuntimeMetadataModel
    from sqlalchemy import select
    async with world.runtime.session_factory() as session:
        rows = (await session.scalars(select(RuntimeMetadataModel).where(
            RuntimeMetadataModel.key.startswith("manager-worker-answer:")))).all()
    return [json.loads(row.value) for row in rows]


async def test_saved_answer_recovers_after_ack_without_running_memory_task(world, monkeypatch):
    from local_runtime.manager.controls import WorkerControls
    await snapshot(world)
    spawn = world.server._spawn_task
    monkeypatch.setattr(world.server, "_spawn_task", lambda *_args: None)
    result = await world.controls.answer(USER, world.chat_id, "request-current", {"choice": "A"})
    assert result["accepted"] and result["intent_id"]
    saved = await answer_rows(world)
    assert saved[0]["state"] == "pending"
    assert saved[0]["intent"]["user_id"] == USER
    assert saved[0]["intent"]["content"] == {"choice": "A"}
    await world.server.stream_store.close()
    reopened = CachedStreamSessionStore(await SqliteStreamSessionStore.open(world.stream_path))
    world.server.stream_store = reopened
    world.stream_stores.append(reopened)
    monkeypatch.setattr(world.server, "_spawn_task", spawn)
    entered, release = asyncio.Event(), asyncio.Event()

    async def resume(*args, **kwargs):
        entered.set()
        await release.wait()
        yield {"type": "text_delta", "text": "Recovered answer"}
        yield {"type": "done"}

    monkeypatch.setattr(world.runtime, "resume_pending_elicitation", resume)
    world.server._active_chats.pop(world.chat_id)
    recovered = WorkerControls(world.service)
    recovered.bind(world.server)
    try:
        assert (await recovered.recover_answers())["scheduled"] == 1
        await asyncio.wait_for(entered.wait(), 10)
        release.set()
        async with asyncio.timeout(10):
            while (await answer_rows(world))[0]["state"] != "delivered":
                await asyncio.sleep(0.01)
    finally:
        release.set()


async def test_recovered_answer_refuses_changed_schema_and_other_account(world, monkeypatch):
    from local_runtime.manager.controls import WorkerControls
    state = await snapshot(world)
    monkeypatch.setattr(world.server, "_spawn_task", lambda *_args: None)
    await world.controls.answer(USER, world.chat_id, "request-current", {"choice": "A"})
    recovered = WorkerControls(world.service)
    recovered.bind(world.server)
    original_identity = world.runtime.auth.effective_identity

    async def another_account(**_kwargs):
        return "another-user", "another@example.invalid"

    monkeypatch.setattr(world.runtime.auth, "effective_identity", another_account)
    assert (await recovered.recover_answers())["scheduled"] == 0
    assert (await answer_rows(world))[0]["state"] == "pending"
    monkeypatch.setattr(world.runtime.auth, "effective_identity", original_identity)
    state.pending_deferred.payload["requested_schema"] = {"type": "object", "required": ["new_field"]}
    await world.server.stream_store.save(state)
    assert (await recovered.recover_answers())["stale"] == 1
    assert (await answer_rows(world))[0]["state"] == "stale"


async def test_answer_persistence_failure_never_acknowledges_or_schedules(world, monkeypatch):
    await snapshot(world)
    scheduled = []

    async def fail(*_args):
        raise RuntimeError("Answer storage unavailable")

    monkeypatch.setattr(world.controls, "_persist_answer", fail)
    monkeypatch.setattr(world.server, "_spawn_task", lambda *args: scheduled.append(args))
    with pytest.raises(RuntimeError, match="storage"):
        await world.controls.answer(USER, world.chat_id, "request-current", {"choice": "A"})
    assert scheduled == [] and await answer_rows(world) == []
