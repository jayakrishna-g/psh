"""Stored model messages carry no per-request system prompt."""

from __future__ import annotations

from pathlib import Path

from local_runtime.persistence.chat.message_dump import dump_messages
from local_runtime.persistence.chat.message_store import MessageStore
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart

PROMPT = "You are Cairnly. " * 5000


def _history():
    return [
        ModelRequest(parts=[UserPromptPart(content="hi")], instructions=PROMPT),
        ModelResponse(parts=[TextPart(content="hello")]),
        ModelRequest(parts=[UserPromptPart(content="again")], instructions=PROMPT),
    ]


def test_requests_are_dumped_without_instructions_and_the_rest_is_unchanged() -> None:
    messages = _history()
    dumped = dump_messages(messages)

    assert [m["instructions"] for m in dumped if m["kind"] == "request"] == [None, None]
    assert "instructions" not in dumped[1]
    assert PROMPT not in str(dumped)
    assert dumped[0]["parts"][0]["content"] == "hi"
    assert messages[0].instructions == PROMPT  # the live objects are untouched


def test_chats_saved_with_instructions_still_load(tmp_path: Path) -> None:
    saved = MessageStore.dump_messages(_history())
    saved[0]["instructions"] = PROMPT  # a line an older runtime wrote

    loaded = MessageStore.load_messages(saved)

    assert loaded[0].instructions == PROMPT
    assert loaded[2].instructions is None


def test_a_saved_turn_is_far_smaller_than_one_with_the_prompt() -> None:
    import json

    from pydantic_ai.messages import ModelMessagesTypeAdapter

    full = len(ModelMessagesTypeAdapter.dump_json(_history()))
    trimmed = len(json.dumps(dump_messages(_history())))
    assert trimmed < full / 10
