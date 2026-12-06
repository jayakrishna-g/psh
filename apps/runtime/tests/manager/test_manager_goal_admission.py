"""Coordinator management never acquires an unattended goal loop."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing

import pytest
from fastapi import HTTPException
from local_runtime.chat.goal import GoalRecord
from local_runtime.chat.http_router import resume_chat_goal, set_chat_goal
from local_runtime.chat.sessions import SessionManager
from local_runtime.harness.task_listener import TaskWakeup
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.request_recovery import (
    RecoveryCheckpoint,
    conversation_revision,
)
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.runtime.socket_server import RuntimeSocketIOServer
from local_runtime.schemas.chat import GoalSetRequest
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.profiles import ModelProfile
from cairnly_sdk.client.ws_protocol import PromptMessage


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings, monkeypatch) -> AsyncIterator[SessionManager]:
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    async def respond(_messages, _info):
        yield "User-requested turn completed."

    async def model(*_args, **_kwargs):
        return FunctionModel(stream_function=respond, profile=ModelProfile(supported_native_tools=frozenset())), LlmModelConfig(
            llm_id="test-model", display_name="Test", model_name="test-model",
        )

    monkeypatch.setattr(manager.llm_registry, "build_model_with_config", model)
    await manager.manager_thread.configure("test-user", enabled=True)
    await manager.manager_thread.ensure_session("test-user", llm_id="test-model")
    yield manager
    await manager.close_all()


@pytest.mark.parametrize("operation", ["set", "resume"])
@pytest.mark.parametrize("entry", ["service", "route"])
async def test_coordinator_goal_mutation_cannot_arm_a_loop(runtime, operation, entry) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    _, workspace_id = await runtime.store.get_chat_ownership(chat_id)
    original = None
    if operation == "resume":
        original = await runtime.goal_store.put(
            chat_id, GoalRecord.create("Observe progress"), expect_revision=None,
        )
    with pytest.raises(ValueError if entry == "service" else HTTPException) as error:
        if entry == "service":
            if operation == "set":
                await runtime.set_goal(chat_id, "Observe progress")
            else:
                await runtime.resume_goal(chat_id)
        elif operation == "set":
            await set_chat_goal(
                workspace_id, chat_id, GoalSetRequest(condition="Observe progress"),
                runtime.chat_repository, runtime,
            )
        else:
            await resume_chat_goal(workspace_id, chat_id, runtime.chat_repository, runtime)
    if entry == "route":
        assert error.value.status_code == 422
    assert chat_id not in runtime._armed_goals
    assert not runtime.goal_turn_owed(chat_id)
    assert await runtime.get_goal(chat_id) == original


@pytest.mark.parametrize("entry", ["rounds", "owed"])
async def test_persisted_coordinator_goal_never_continues(runtime, entry) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    record = await runtime.goal_store.put(
        chat_id, GoalRecord.create("Observe progress", max_rounds=1), expect_revision=None,
    )
    # Reproduce a goal armed by an older runtime, without invoking the new gate.
    runtime._armed_goals.add(chat_id)
    runtime._goal_disarmed[chat_id] = asyncio.Event()
    runtime._goal_turn_pending.add(chat_id)
    if entry == "owed":
        assert await runtime.claim_pending_goal_turn(chat_id) is None
    else:
        async with aclosing(runtime._run_goal_rounds(chat_id, None, False)) as rounds:
            assert await anext(rounds, None) is None
    assert chat_id not in runtime._armed_goals
    assert not runtime.goal_turn_owed(chat_id)
    assert await runtime.get_goal(chat_id) == record


async def test_worker_goal_still_arms_and_resumes(runtime, tmp_path) -> None:
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id)
    initial = await runtime.set_goal(chat.chat_id, "Finish the worker task", max_rounds=2)
    assert chat.chat_id in runtime._armed_goals
    await runtime.pause_goal(chat.chat_id)
    assert chat.chat_id not in runtime._armed_goals
    resumed = await runtime.resume_goal(chat.chat_id)
    assert resumed is not None and resumed.id == initial.id
    assert resumed.is_runnable
    assert chat.chat_id in runtime._armed_goals


@pytest.mark.parametrize("kind", ["goal", "steering_wakeup"])
async def test_runtime_events_cannot_start_coordinator_turns(runtime, kind) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    event = {"kind": kind, "event_id": "legacy-wakeup", "audience": "model", "summary": "Continue"}
    server = RuntimeSocketIOServer()
    server.manager = runtime
    try:
        assert await server.start_runtime_turn(chat_id, "Keep coordinating", event) is False
        assert await server.stream_store.load(chat_id) is None
    finally:
        await server.close()


async def test_persisted_runtime_event_cannot_replay_as_coordinator_work(runtime) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    _, workspace_id = await runtime.store.get_chat_ownership(chat_id)
    with pytest.raises(ValueError, match="verified worker feedback"):
        _ = [event async for event in runtime.run_prompt(
            chat_id, prompt="Continue the old goal", runtime_event={
                "kind": "goal", "event_id": "old-goal", "audience": "model", "summary": "Resume",
            },
        )]
    assert runtime.chat_agents.get(chat_id) is None
    assert await runtime.message_store.read_ui_history(workspace_id=workspace_id, chat_id=chat_id) == []


async def test_legacy_goal_checkpoint_is_not_scheduled_for_coordinator_recovery(runtime) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    _, workspace_id = await runtime.store.get_chat_ownership(chat_id)
    message_id = await runtime.message_store.append_user_turn(
        workspace_id=workspace_id, chat_id=chat_id, content="Continue the old goal",
        ui_meta={"runtime_event": {"kind": "goal", "audience": "model", "event_id": "old-goal"}},
    )
    checkpoint = RecoveryCheckpoint(
        request_id="legacy-goal-request", chat_id=chat_id, workspace_id=workspace_id,
        user_message_id=message_id, llm_id="test-model",
        history_revision=await conversation_revision(runtime.message_store, workspace_id, chat_id),
        manager_observation_only=False, payload={"gateway_backed": True, "user_id": "test-user"},
    )
    assert await runtime.validate_model_recovery(checkpoint) is False
    with pytest.raises(ValueError, match="verified worker feedback"):
        _ = [event async for event in runtime.resume_model_request(checkpoint)]
    assert runtime.chat_agents.get(chat_id) is None


async def test_old_task_listener_is_retired_without_waking_coordinator(runtime) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    server = RuntimeSocketIOServer()
    server.manager = runtime
    try:
        assert await server.submit_task_wakeup(TaskWakeup(
            chat_id=chat_id, shell_id="old-task", exit_code=0, status="completed",
            submission_id="old-task-notification", backend=None,
        )) is True
        assert await runtime.steering_queue.rows(chat_id) == []
        assert await server.stream_store.load(chat_id) is None
    finally:
        await server.close()


@pytest.mark.parametrize("read_only", [True, False])
async def test_coordinator_user_queue_still_runs_with_original_authority(runtime, read_only) -> None:
    chat_id = runtime.manager_thread.chat_id("test-user")
    _, workspace_id = await runtime.store.get_chat_ownership(chat_id)
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(runtime.session_factory))
    server.manager = runtime
    runtime._emit_stream_event = server.emit_to_chat
    try:
        server._active_chats[chat_id] = asyncio.current_task()
        ack = await server._submit_prompt("desktop", PromptMessage(
            chat_id=chat_id, prompt="Check current work" if read_only else "Manage current work",
            submission_id="sub_manager_check_queue" if read_only else "sub_user_queued_request", enqueue=True,
        ))
        assert ack.accepted is True and ack.disposition == "queued"
        server._active_chats.pop(chat_id)
        assert await server._start_next_queued_prompt("desktop", chat_id) is True
        async with asyncio.timeout(5):
            while chat_id in server._active_chats:
                await asyncio.sleep(0.01)
        history = load_for_ui(await runtime.message_store.read_ui_history(
            workspace_id=workspace_id, chat_id=chat_id,
        ), chat_id=chat_id)
        assert [row["role"] for row in history] == ["user", "assistant"]
        assert history[0]["metadata"]["manager_observation_only"] is read_only
        assert await server.prompt_queue_store.list(chat_id) == []
    finally:
        if server._active_chats.get(chat_id) is asyncio.current_task():
            server._active_chats.pop(chat_id)
        await server.close()
