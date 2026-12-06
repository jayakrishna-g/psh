"""Restore authority survives real Coordinator turns and workspace lock waits."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import pytest
from local_runtime.auth import http_router as auth_routes
from local_runtime.auth.events_router import auth_events
from local_runtime.auth.http_router import auth_callback
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.auth.tracker import AuthTracker
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.persistence.sql.models import RuntimeMetadataModel
from local_runtime.state_machines.auth.states import AuthState
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.profiles import ModelProfile
from sqlalchemy import select
from tests.manager import test_manager_archive_admission as archive_fixtures
from tests.manager.test_manager_archive_admission import checkpoint, worker
from cairnly_sdk.chat.service import ChatDomainError

runtime = archive_fixtures.runtime


def observe_restore_lock(runtime, workspace_id, monkeypatch):
    entered = asyncio.Event()

    @asynccontextmanager
    async def observed_lock(target):
        if target == workspace_id:
            entered.set()
        async with runtime.workspace_lifecycle_lock(target):
            yield

    monkeypatch.setattr(runtime.chat_repository, "_workspace_lifecycle_lock", observed_lock)
    return entered


@pytest.mark.parametrize("transition", ["unchanged", "disabled", "logged_out", "actor_replaced"])
async def test_restore_in_actual_coordinator_turn_rechecks_authority(
    runtime, tmp_path, monkeypatch, fake_supabase, transition,
):
    await runtime.auth.save_auth_payload({
        "session_token": "synthetic-session-A", "user": {"id": "test-user"},
    })
    # Only the external identity provider and model are scripted. Persistence,
    # auth transitions, tool dispatch, cancellation and the workspace lock run.
    monkeypatch.setattr(runtime.auth.supabase, "_http_client_factory", fake_supabase.client_factory)
    runtime.settings.auto_review_llm_id = None
    workspace, target = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(target.chat_id)
    await runtime.manager_thread.configure("test-user", enabled=True)
    manager = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")

    def respond(messages, info):
        if not info.function_tools:
            return ModelResponse(parts=[TextPart("SAFE")])
        if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("The restore has returned.")])
        return ModelResponse(parts=[ToolCallPart(
            "manager_restore_chat", {"chat_id": target.chat_id, "action_id": "restore-after-wait"},
            tool_call_id="restore-call",
        )])

    async def stream(messages, info):
        for part in respond(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}
            else:
                yield part.content

    async def model(*args, **kwargs):
        return FunctionModel(
            respond, stream_function=stream,
            profile=ModelProfile(supported_native_tools=frozenset()),
        ), LlmModelConfig(llm_id="test-model", display_name="Test", model_name="test-model")

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    entered = observe_restore_lock(runtime, workspace.id, monkeypatch)
    events = RuntimeEventApp()
    dedup = SagaDedup()
    events.dependency_overrides[get_session_manager] = lambda: runtime
    events.dependency_overrides[get_saga_dedup] = lambda: dedup
    events.include_router(auth_events)
    await events.start()
    tracker = AuthTracker(publisher=AuthPublisher(events), initial_state=AuthState.AUTHENTICATED)
    signals = []
    runtime.auth.set_auth_event_callback(lambda signal: signals.append(asyncio.create_task(tracker.on_signal(signal))))
    lock = runtime.workspace_lifecycle_lock(workspace.id)
    await lock.acquire()

    async def consume():
        return [event async for event in runtime.run_prompt(manager["chat_id"], prompt="Restore my archived worker chat.")]

    turn = asyncio.create_task(consume())
    waiting = asyncio.create_task(entered.wait())
    try:
        done, _ = await asyncio.wait([turn, waiting], timeout=10, return_when=asyncio.FIRST_COMPLETED)
        assert waiting in done, "The Coordinator tool did not reach the workspace lock"
        assert not turn.done()
        assert runtime.chat_agents.get(manager["chat_id"]).state.value == "streaming"

        if transition == "disabled":
            await runtime.manager_thread.configure("test-user", enabled=False)
        elif transition == "logged_out":
            await runtime.auth.logout()
            await asyncio.gather(*signals)
            assert tracker.state == AuthState.UNAUTHENTICATED
        elif transition == "actor_replaced":
            state, _ = auth_routes._new_pending_login()
            fake_supabase.issue_code("synthetic-code", "another-user")
            response = await auth_callback(
                runtime.auth, code="synthetic-code", state=state, error=None, error_description=None,
            )
            assert response.status_code == 200
            await asyncio.gather(*signals)
            # A Cairnly Cloud account switch never changes who owns local work.
            assert (await runtime.auth.effective_identity())[0] == "test-user"
            assert tracker.state == AuthState.AUTHENTICATED

        if transition == "disabled":
            # These controls must still cancel the real tool while it waits.
            await asyncio.wait_for(asyncio.gather(turn, return_exceptions=True), 10)
        lock.release()
        await asyncio.wait_for(asyncio.gather(turn, return_exceptions=True), 10)
        status = (await runtime.store.get_chat_by_id(target.chat_id)).status
        async with runtime.session_factory() as db:
            rows = (await db.scalars(select(RuntimeMetadataModel).where(
                RuntimeMetadataModel.key.startswith("manager-action:"),
            ))).all()
        [receipt] = [json.loads(row.value) for row in rows]
        if transition != "disabled":
            # Cairnly Cloud sign-out or account switch is not a local authority change.
            assert status == "active"
            assert receipt["state"] == "succeeded"
            assert receipt["result"]["chat_id"] == target.chat_id
            await runtime.recovery_store.create(checkpoint(target.chat_id, workspace.id))
        else:
            assert status == "archived"
            assert receipt["state"] == "needs_review"
            with pytest.raises(ValueError, match="deleted"):
                await runtime.recovery_store.create(checkpoint(target.chat_id, workspace.id))
    finally:
        if lock.locked():
            lock.release()
        for task in (turn, waiting):
            if not task.done():
                task.cancel()
        await asyncio.gather(turn, waiting, *signals, return_exceptions=True)
        await events.close()


async def test_waiting_restore_rechecks_feature_without_turn_cancellation(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    await runtime.manager_thread.configure("test-user", enabled=True)
    entered = observe_restore_lock(runtime, workspace.id, monkeypatch)
    lock = runtime.workspace_lifecycle_lock(workspace.id)
    await lock.acquire()
    restore = asyncio.create_task(runtime.manager_thread.restore_chat("test-user", chat.chat_id))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        await runtime.manager_thread.configure("test-user", enabled=False)
        lock.release()
        with pytest.raises(PermissionError, match="disabled"):
            await asyncio.wait_for(restore, 5)
        assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "archived"
        with pytest.raises(ValueError, match="deleted"):
            await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))
    finally:
        if lock.locked():
            lock.release()
        if not restore.done():
            restore.cancel()
        await asyncio.gather(restore, return_exceptions=True)


async def test_ordinary_restore_keeps_ownership_checks_without_coordinator_enabled(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    assert (await runtime.manager_thread.settings("test-user")).enabled is False

    with pytest.raises(ChatDomainError):
        await runtime.chat_repository.restore_chat(chat.chat_id, user_id="another-user")
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "archived"
    restored = await runtime.chat_repository.restore_chat(chat.chat_id, user_id="test-user")
    assert restored.status == "active"
    assert restored.user_id == "test-user"
    await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))
