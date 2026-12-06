"""User-facing Manager messages remain ordinary, replayable tool returns."""

from __future__ import annotations

import json

import pytest
from local_runtime.harness.deps import HarnessDeps
from local_runtime.manager.agent import build_manager_runtime
from local_runtime.manager.context import observation_only
from local_runtime.manager.messages import user_message_from_result, visible_reply_text
from local_runtime.persistence.chat.history_codec import load_for_ui
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from tests.manager import test_manager_capabilities as fixtures
from cairnly_sdk.client.ws_protocol import PromptMessage

manager_factory_runtime = fixtures.manager_factory_runtime


def test_escaped_unicode_display_results_obey_the_same_character_budget():
    text = "😀" * 12_000
    assert user_message_from_result(json.dumps({"kind": "manager_user_message", "message": text})) == text
    assert user_message_from_result({"kind": "manager_user_message", "message": text + "😀"}) is None


@pytest.mark.parametrize("urgency", [None, "needs_you"])
@pytest.mark.parametrize("read_only", [False, True])
async def test_manager_can_publish_a_message_without_approval_and_reload_it(manager_factory_runtime, read_only, urgency):
    factory = manager_factory_runtime
    text = "The tests passed. [Open worker](cairnly://workspace/project/chat/worker)."
    arguments = {"message": text} if urgency is None else {"message": text, "urgency": urgency}

    def respond(messages, info):
        assert "show_user_message" in {tool.name for tool in info.function_tools}
        returned = [part for message in messages for part in message.parts
                    if isinstance(part, ToolReturnPart) and part.tool_name == "show_user_message"]
        if not returned:
            return ModelResponse(parts=[ToolCallPart("show_user_message", arguments, "display-result")])
        # Without an urgency, a message only marks the conversation unread.
        assert returned[-1].content == {"kind": "manager_user_message", "message": text, "urgency": urgency or "fyi"}
        return ModelResponse(parts=[TextPart("Done.")])

    factory.respond = respond
    prompt = PromptMessage(chat_id=factory.chat.chat_id, prompt="Check progress", submission_id=(
            "sub_manager_check_display" if read_only else "sub_user_display_result"
        ))
    events = [event async for event in factory.runtime.run_prompt(
        prompt.chat_id, prompt=prompt.prompt, submission_id=prompt.submission_id,
        submission_payload_hash=prompt.submission_payload_hash(),
        queue_id="external:display-user-message",
    )]
    assert not any(event["type"] == "approval_request" for event in events)
    assert not any(event["type"] == "error" for event in events)
    assert any(event["type"] == "tool_result" for event in events)
    _, workspace_id = await factory.runtime.store.get_chat_ownership(factory.chat.chat_id)
    lines = await factory.runtime.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=factory.chat.chat_id,
    )
    records = load_for_ui(lines, chat_id=factory.chat.chat_id)
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert "show_user_message" in str(assistant["content_parts"])
    assert text in str(assistant["content_parts"])
    assert len([record for record in records if record["role"] == "user"]) == 1
    assert visible_reply_text(assistant["content_parts"], assistant["content"]) == text, assistant["content_parts"]


@pytest.mark.parametrize("message", ["", "   ", "x" * 12_001])
async def test_invalid_display_message_is_rejected_by_the_real_tool(manager_factory_runtime, message):
    factory = manager_factory_runtime
    attempts = 0

    def respond(messages, info):
        nonlocal attempts
        assert "show_user_message" in {tool.name for tool in info.function_tools}
        attempts += 1
        if attempts == 1:
            return ModelResponse(parts=[ToolCallPart("show_user_message", {"message": message}, "bad-display")])
        assert not any(isinstance(part, ToolReturnPart) and part.tool_name == "show_user_message"
                       for response in messages for part in response.parts)
        return ModelResponse(parts=[TextPart("Corrected.")])

    factory.respond = respond
    built = await build_manager_runtime(factory.service, factory.chat, factory.owner)
    result = await built.agent.run("Report", deps=HarnessDeps(
        backend=built.backend, user_id=factory.chat.user_id, chat_id=factory.chat.chat_id,
    ))
    assert result.output == "Corrected."


async def test_display_tool_cannot_be_called_from_a_worker_chat(manager_factory_runtime):
    factory = manager_factory_runtime
    factory.respond = lambda _messages, _info: ModelResponse(parts=[ToolCallPart(
        "show_user_message", {"message": "Unexpected"}, "foreign-display",
    )])
    built = await build_manager_runtime(factory.service, factory.chat, factory.owner)
    token = observation_only.set(False)
    try:
        with pytest.raises(PermissionError, match="exclusive to Space Assistant"):
            await built.agent.run("Report", deps=HarnessDeps(
                backend=built.backend, user_id=factory.chat.user_id, chat_id="ordinary-worker",
            ))
    finally:
        observation_only.reset(token)
