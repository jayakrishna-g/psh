"""Real Socket.IO queue -> worker Runtime -> Manager Runtime feedback flow."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.manager.events import combine_wakeups
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.runtime.manager_controls import RESUME_PROMPT
from local_runtime.runtime.socket_server import RuntimeSocketIOServer
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from tests.manager import test_manager_capabilities as fixtures
from cairnly_sdk.client.session import (
    PendingInteraction,
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
)
from cairnly_sdk.client.ws_protocol import PromptMessage

manager_factory_runtime = fixtures.manager_factory_runtime
USER = "test-user"


@pytest.fixture
async def transport(manager_factory_runtime, tmp_path):
    factory = manager_factory_runtime
    runtime, service = factory.runtime, factory.service
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(
        runtime.session_factory, people_first=is_manager_chat_id, combine_wakeups=combine_wakeups,
    ))
    server.manager = runtime
    service.submit_prompt = server.submit_managed_prompt
    service.controls.bind(server)
    service.worker_events.submit = server.submit_manager_feedback
    service.worker_events.snapshot = server.stream_store.load

    async def wake(chat_id):
        return await server._start_next_queued_prompt("", chat_id)

    service.worker_events.wake = wake
    workspace = await service.create_workspace(USER, str(tmp_path / "project"))
    worker = await service.create_chat(USER, workspace["id"], title="Verification")

    def respond(_messages, info):
        is_manager = "You are Cairnly Space Assistant" in (info.instructions or "")
        return ModelResponse(parts=[TextPart("Manager received the verified worker outcome." if is_manager
                                             else "Worker verification passed.")])

    factory.respond = respond
    yield factory, server, worker
    await server.close()


async def wait_until(check):
    async with asyncio.timeout(20):
        while not await check():
            await asyncio.sleep(.02)


async def manager_replied(factory):
    _, workspace_id = await factory.runtime.store.get_chat_ownership(factory.chat.chat_id)
    lines = await factory.runtime.message_store.read_ui_history(workspace_id=workspace_id, chat_id=factory.chat.chat_id)
    return "Manager received the verified worker outcome." in str(lines)


async def test_actual_worker_turn_automatically_queues_and_runs_manager(transport):
    factory, server, worker = transport
    ack = await factory.service.send_message(USER, worker["chat_id"], "Verify the change")
    assert ack["accepted"]
    await wait_until(lambda: manager_replied(factory))


async def test_paused_worker_question_is_answered_by_manager_then_final_outcome_returns(transport):
    factory, server, worker = transport
    question = {}
    original_emit = server.sio.emit

    async def capture(kind, payload, **kwargs):
        if kind == "approval_request" and payload.get("chat_id") == worker["chat_id"]:
            question.update(payload)
        await original_emit(kind, payload, **kwargs)

    server.sio.emit = capture

    def respond(messages, info):
        if "You are Cairnly Space Assistant" in (info.instructions or ""):
            feedback = [str(part.content) for message in messages for part in message.parts
                        if hasattr(part, "content") and 'kind="manager_worker_feedback"' in str(part.content)]
            if feedback and 'status="paused"' in feedback[-1]:
                answered = any(isinstance(part, ToolReturnPart) and part.tool_name == "manager_answer_question"
                               for part in messages[-1].parts)
                if not answered:
                    return ModelResponse(parts=[ToolCallPart("manager_answer_question", {
                        "chat_id": worker["chat_id"], "request_id": question["request_id"],
                        "answers": {"worker-question": ["Local"]},
                    }, "manager-answer")])
                return ModelResponse(parts=[TextPart("Manager answered the worker question.")])
            return ModelResponse(parts=[TextPart("Manager received the verified worker outcome.")])
        returned = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)
                    and part.tool_name == "ask_user_question"]
        if returned:
            assert "Local" in str(returned[-1].content)
            return ModelResponse(parts=[TextPart("Worker verification passed.")])
        return ModelResponse(parts=[ToolCallPart("ask_user_question", {
            "questions": [{"question": "Which environment?", "options": ["Local", "Hosted"]}],
        }, "worker-question")])

    factory.respond = respond
    await factory.service.send_message(USER, worker["chat_id"], "Verify locally; answer the worker's environment question")
    await wait_until(lambda: manager_replied(factory))
    assert question
    assert await factory.runtime.message_store.read_pending_approval(workspace_id=worker["workspace_id"],
                                                                   chat_id=worker["chat_id"]) is None
    assert not await server.prompt_queue_store.list(factory.chat.chat_id)
    history = [str(message) for messages, _info in factory.requests for message in messages]
    assert any('kind="manager_worker_feedback"' in text and "Worker verification passed." in text for text in history)


@pytest.mark.parametrize("blocked", ["stopped", "approval", "elicitation"])
async def test_automatic_update_waits_for_manager_stop_or_current_interaction(transport, blocked):
    factory, server, worker = transport
    chat_id = factory.chat.chat_id
    if blocked == "stopped":
        server.hold_prompt_queue(chat_id)
    else:
        kind = PendingInteractionKind.approval if blocked == "approval" else PendingInteractionKind.elicitation
        await server.stream_store.create(StreamSessionState(
            chat_id=chat_id, status=StreamStatus.awaiting_client,
            pending_deferred=PendingInteraction(kind=kind, request_id="manager-pending"),
        ))
    await factory.service.send_message(USER, worker["chat_id"], "Verify the change")

    async def queued():
        return bool(await server.prompt_queue_store.list(chat_id))

    await wait_until(queued)
    await factory.service.worker_events.recover()
    assert not await manager_replied(factory)
    assert len(await server.prompt_queue_store.list(chat_id)) == 1
    if blocked == "stopped":
        assert chat_id in server._held_queues
        assert await server.resume_prompt_queue("user-resume", chat_id)
    else:
        state = await server.stream_store.load(chat_id)
        assert state.pending_deferred.request_id == "manager-pending"
        state.pending_deferred, state.status = None, StreamStatus.done
        await server.stream_store.save(state)
        assert await server._start_next_queued_prompt("user-answer", chat_id)
    await wait_until(lambda: manager_replied(factory))


async def test_a_person_is_answered_before_background_work_which_then_resumes(transport, monkeypatch):
    factory, server, worker = transport
    chat_id = factory.chat.chat_id
    busy, release = asyncio.Event(), asyncio.Event()
    handled = []

    async def execute(_backend, command, timeout):
        busy.set()
        await release.wait()  # a long command that only an interruption ends

    monkeypatch.setattr(SandboxedLocalBackend, "async_execute", execute)

    def respond(messages, info):
        if "You are Cairnly Space Assistant" not in (info.instructions or ""):
            return ModelResponse(parts=[TextPart("Worker verification passed.")])
        prompt = str(messages[-1].parts[-1].content) if messages[-1].parts else ""
        returned = any(isinstance(part, ToolReturnPart) for part in messages[-1].parts)
        if 'kind="manager_worker_feedback"' in prompt and not returned:
            handled.append("update")
            return ModelResponse(parts=[ToolCallPart("execute", {"command": "glab ci trace 1"}, "slow-check")])
        if prompt == "What is everyone working on?":
            handled.append("person")
        elif prompt == RESUME_PROMPT:
            handled.append("resume")
        return ModelResponse(parts=[TextPart("Manager received the verified worker outcome.")])

    factory.respond = respond
    await factory.service.send_message(USER, worker["chat_id"], "Verify the change")
    async with asyncio.timeout(20):
        await busy.wait()
    ack = await server._submit_prompt("desktop", PromptMessage(
        chat_id=chat_id, prompt="What is everyone working on?", enqueue=True,
    ))
    assert ack.accepted and ack.disposition == "queued"

    async def resumed():
        return handled[-1:] == ["resume"] and chat_id not in server._active_chats

    await wait_until(resumed)
    assert handled == ["update", "person", "resume"], "The person goes first; the update resumes after"
    assert not await server.prompt_queue_store.list(chat_id)


async def test_a_message_behind_an_approval_declines_it_and_is_answered(transport, monkeypatch):
    factory, server, worker = transport
    chat_id = factory.chat.chat_id
    handled = []

    async def no_reviewer(*_args, **_kwargs):
        raise RuntimeError("review model offline")

    # Without a reviewer the archive waits for the user, who never answers it.
    monkeypatch.setattr(factory.runtime.llm_registry, "build_model", no_reviewer)

    def respond(messages, info):
        if "You are Cairnly Space Assistant" not in (info.instructions or ""):
            return ModelResponse(parts=[TextPart("Worker verification passed.")])
        last = messages[-1].parts[-1]
        prompt = str(getattr(last, "content", ""))
        if prompt == "Archive the verification worker":
            handled.append("archive")
            return ModelResponse(parts=[ToolCallPart("manager_archive_chat", {"chat_id": worker["chat_id"]}, "archive")])
        if isinstance(last, ToolReturnPart):
            handled.append("declined" if "the user sent a new message" in str(last.content) else f"returned:{last.content}")
            return ModelResponse(parts=[TextPart("Left it alone.")])
        if prompt == "What's the status?":
            handled.append("person")
        return ModelResponse(parts=[TextPart("All quiet.")])

    factory.respond = respond
    await server._submit_prompt("desktop", PromptMessage(chat_id=chat_id, prompt="Archive the verification worker", enqueue=True))

    async def waiting_for_approval():
        _, workspace_id = await factory.runtime.store.get_chat_ownership(chat_id)
        return await factory.runtime.message_store.read_pending_approval(workspace_id=workspace_id, chat_id=chat_id)

    await wait_until(waiting_for_approval)
    ack = await server._submit_prompt("second-client", PromptMessage(chat_id=chat_id, prompt="What's the status?", enqueue=True))
    assert ack.disposition == "queued"

    async def answered():
        return "person" in handled and chat_id not in server._active_chats

    await wait_until(answered)
    assert handled[0] == "archive" and handled[1] == "declined" and handled[-1] == "person"
    assert (await factory.runtime.store.get_chat_by_id(worker["chat_id"])).status == "active"


def asks_when(trigger, declined=None):
    """A Space Assistant that asks one question whenever ``trigger`` matches its prompt.

    When the question comes back declined it asks again, as a model reading a decline
    as "no answer" did live, and records what it was told in ``declined``.
    """
    arguments = {"questions": [{"question": "Ship it?", "options": ["Yes", "No"]}]}

    def respond(messages, info):
        if "You are Cairnly Space Assistant" not in (info.instructions or ""):
            return ModelResponse(parts=[TextPart("Worker verification passed.")])
        last = messages[-1].parts[-1]
        if isinstance(last, ToolReturnPart) and last.tool_name == "ask_user_question" and declined is not None:
            declined.append(str(last.content))
            again = {"message": "I didn't get your answer. Ship it?", "urgency": "needs_you"}
            return ModelResponse(parts=[ToolCallPart("show_user_message", again, "again")])
        if isinstance(last, ToolReturnPart):
            return ModelResponse(parts=[TextPart("Understood.")])
        if trigger(str(getattr(last, "content", ""))):
            return ModelResponse(parts=[ToolCallPart("ask_user_question", arguments, "ask")])
        return ModelResponse(parts=[TextPart("All quiet.")])

    return respond


async def question_pending(factory):
    chat_id = factory.chat.chat_id
    _, workspace_id = await factory.runtime.store.get_chat_ownership(chat_id)
    return await factory.runtime.message_store.read_pending_approval(workspace_id=workspace_id, chat_id=chat_id)


async def test_a_question_from_background_work_is_declined_by_the_users_next_message(transport):
    factory, server, worker = transport
    chat_id = factory.chat.chat_id
    declined = []
    factory.respond = asks_when(lambda prompt: 'kind="manager_worker_feedback"' in prompt, declined)
    await factory.service.send_message(USER, worker["chat_id"], "Verify the change")

    await wait_until(lambda: question_pending(factory))
    ack = await server._submit_prompt("second-client", PromptMessage(chat_id=chat_id, prompt="Yes, ship it", enqueue=True))
    assert ack.disposition == "queued"

    async def answered():
        return (not await question_pending(factory) and chat_id not in server._active_chats
                and any("Yes, ship it" in str(messages) for messages, _ in factory.requests))

    await wait_until(answered)
    assert declined and "the user sent a new message" in declined[0], "The turn knows the user wrote"
