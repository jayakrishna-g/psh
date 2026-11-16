"""``storage/history_codec.py`` round-trips and bug-fix invariants.

Covers:

- A multi-message turn (tool call + tool return + final text) collapses into
  one assistant ``ChatMessageRecord`` instead of three (the bug fix).
- ``compaction`` and ``plan_saved`` lines surface as their own roles.
- ``load_for_agent`` decodes the same lines back into pydantic-ai
  ``ModelMessage``s for the agent loop.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from local_runtime.persistence.chat.history_codec import load_for_agent, load_for_ui
from pydantic_ai.messages import (
    ImageUrl,
    ModelMessagesTypeAdapter,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider


def test_steering_replay_keeps_provenance_and_does_not_shrink_at_next_run():
    from local_runtime.chat.steering import steering_ids, steering_message
    from pydantic_ai._agent_graph import _clean_message_history

    row = SimpleNamespace(id="steer_1", chat_id="chat", created_at="2026-10-01T00:00:00Z",
                          payload={"steering_source": "user", "prompt": "change direction"})
    payloads = _dump([ModelRequest(parts=[UserPromptPart(content="original task")]), steering_message(row)])
    lines = [{"kind": "model_message", "id": str(index), "payload": payload} for index, payload in enumerate(payloads)]
    replay = load_for_agent(lines)
    assert steering_ids(replay) == ["steer_1"]
    assert len(_clean_message_history(replay)) == len(replay)
    assert steering_ids(_clean_message_history(replay)) == ["steer_1"]
    assert [message["content"] for message in load_for_ui(lines, chat_id="chat")] == ["original task", "change direction"]


def _dump(messages: list) -> list[dict]:
    return ModelMessagesTypeAdapter.dump_python(messages, mode="json")


def _user_line(content: str, ts: str = "2026-04-27T00:00:00Z", id: str = "msg_u") -> dict:
    payload = _dump([ModelRequest(parts=[UserPromptPart(content=content)])])[0]
    return {"kind": "model_message", "id": id, "ts": ts, "payload": payload}


def _tool_call_line(
    *,
    tool_call_id: str,
    tool_name: str,
    args: dict,
    ts: str = "2026-04-27T00:00:01Z",
    id: str = "msg_call",
) -> dict:
    payload = _dump(
        [
            ModelResponse(
                parts=[ToolCallPart(tool_call_id=tool_call_id, tool_name=tool_name, args=args)]
            )
        ]
    )[0]
    return {"kind": "model_message", "id": id, "ts": ts, "payload": payload}


def _tool_return_line(
    *,
    tool_call_id: str,
    tool_name: str,
    content: str,
    ts: str = "2026-04-27T00:00:02Z",
    id: str = "msg_return",
) -> dict:
    payload = _dump(
        [
            ModelRequest(
                parts=[
                    ToolReturnPart(tool_call_id=tool_call_id, tool_name=tool_name, content=content)
                ]
            )
        ]
    )[0]
    return {"kind": "model_message", "id": id, "ts": ts, "payload": payload}


def _text_response_line(text: str, ts: str = "2026-04-27T00:00:03Z", id: str = "msg_text") -> dict:
    payload = _dump([ModelResponse(parts=[TextPart(content=text)])])[0]
    return {"kind": "model_message", "id": id, "ts": ts, "payload": payload}


def _turn_meta_line(
    *,
    committed_msg_id: str,
    ui_meta: dict,
    ts: str = "2026-04-27T00:00:04Z",
) -> dict:
    return {
        "kind": "turn_meta",
        "ts": ts,
        "mode": "append",
        "llm_id": "openai/gpt-4.1",
        "harness_mode": "edit",
        "committed_msg_id": committed_msg_id,
        "ui": ui_meta,
    }


def test_multi_message_turn_collapses_to_one_assistant_record() -> None:
    """The bug fix: 3 model_message lines + 1 turn_meta = 1 assistant record
    (not 3, like before)."""
    lines = [
        _user_line("read README and tell me what it says", id="msg_u1"),
        _tool_call_line(
            tool_call_id="call-1",
            tool_name="read_file",
            args={"path": "README.md"},
            id="msg_a1",
        ),
        _tool_return_line(
            tool_call_id="call-1",
            tool_name="read_file",
            content="# Demo\n\nA demo project.",
            id="msg_a2",
        ),
        _text_response_line("It's a demo project — that's the README.", id="msg_a3"),
        _turn_meta_line(
            committed_msg_id="msg_a3",
            ui_meta={
                "content": "It's a demo project — that's the README.",
                "content_parts": [
                    {"type": "tool-call", "toolCallId": "call-1", "toolName": "read_file"},
                    {"type": "tool-result", "toolCallId": "call-1", "result": "..."},
                    {"type": "text", "text": "It's a demo project — that's the README."},
                ],
                "model_name": "openai/gpt-4.1",
                "finish_reason": "stop",
            },
        ),
    ]
    records = load_for_ui(lines, chat_id="chat_x")
    assert len(records) == 2  # user + assistant, NOT user + 3 assistant clones
    assert records[0]["role"] == "user"
    assert records[0]["content"] == "read README and tell me what it says"
    assert records[1]["role"] == "assistant"
    assert records[1]["message_id"] == "msg_a3"
    assert records[1]["content"] == "It's a demo project — that's the README."
    assert len(records[1]["content_parts"]) == 3


def test_user_image_parts_are_derived_from_multimodal_payload() -> None:
    payload = _dump(
        [
            ModelRequest(
                parts=[
                    UserPromptPart(
                        content=[
                            "describe this",
                            ImageUrl(url="https://example.com/image.png", media_type="image/png"),
                        ]
                    )
                ]
            )
        ]
    )[0]
    lines = [{"kind": "model_message", "id": "msg_u1", "ts": "x", "payload": payload}]

    records = load_for_ui(lines, chat_id="chat_x")

    assert records == [
        {
            "message_id": "msg_u1",
            "chat_id": "chat_x",
            "role": "user",
            "content": "describe this",
            "metadata": {},
            "content_parts": [
                {
                    "type": "image",
                    "url": "https://example.com/image.png",
                    "media_type": "image/png",
                    "file_name": "",
                    "file_size": 0,
                    "order": 2,
                }
            ],
            "created_at": "x",
            "updated_at": "x",
        }
    ]


def test_user_scratchpad_parts_are_restored_from_trusted_ui_metadata() -> None:
    line = _user_line("Review scratch:file:ref_12345678", id="msg_u1")
    line["ui"] = {
        "scratch_refs": [
            {
                "type": "scratch_ref",
                "scratch_type": "file",
                "ref_id": "ref_12345678",
                "token": "scratch:file:ref_12345678",
                "provider_id": "local",
                "display_name": "report.pdf",
                "target": {
                    "kind": "local_content",
                    "content_id": "sha256:abc",
                    "media_type": "application/pdf",
                    "size_bytes": 42,
                    "sha256": "a" * 64,
                },
            }
        ]
    }

    [record] = load_for_ui([line], chat_id="chat_x")

    assert record["content_parts"][0]["type"] == "scratch_ref"
    assert record["content_parts"][0]["scratch_type"] == "file"
    assert record["content_parts"][0]["ref_id"] == "ref_12345678"


def test_invalid_scratchpad_metadata_does_not_break_history() -> None:
    line = _user_line("literal scratch:file:ref_12345678", id="msg_u1")
    line["ui"] = {
        "scratch_refs": [
            {
                "type": "scratch_ref",
                "scratch_type": "paste",
                "ref_id": "ref_12345678",
                "token": "scratch:file:ref_12345678",
            }
        ]
    }

    [record] = load_for_ui([line], chat_id="chat_x")

    assert record["content"] == "literal scratch:file:ref_12345678"
    assert record["content_parts"] is None


def test_compaction_line_surfaces_as_system_record() -> None:
    lines = [
        {
            "kind": "compaction",
            "id": "cmp_1",
            "ts": "2026-04-27T00:00:00Z",
            "summary": "Summarized 5 prior turns.",
            "previous_segment": "segment-000.jsonl",
            "tokens_summarized": 12345,
        },
        _user_line("continue", id="msg_u1"),
        _text_response_line("Continuing where we left off.", id="msg_a1"),
        _turn_meta_line(
            committed_msg_id="msg_a1", ui_meta={"content": "Continuing where we left off."}
        ),
    ]
    records = load_for_ui(lines, chat_id="chat_x")
    assert records[0]["role"] == "system"
    assert records[0]["metadata"]["kind"] == "compaction"
    assert "Summarized 5 prior turns" in records[0]["content"]
    assert records[1]["role"] == "user"
    assert records[2]["role"] == "assistant"


def test_turn_meta_only_error_restores_assistant_record() -> None:
    lines = [
        _user_line("please continue", id="msg_u1"),
        {
            "kind": "turn_meta",
            "id": "turn_1",
            "ts": "2026-04-27T00:00:05Z",
            "mode": "append",
            "llm_id": "openai/gpt-4.1",
            "ui": {
                "content": "Context window exceeded.",
                "finish_reason": "error",
                "message_metadata": {"error": "context_length_exceeded"},
            },
        },
    ]

    records = load_for_ui(lines, chat_id="chat_x")
    assert len(records) == 2
    assert records[1]["role"] == "assistant"
    assert records[1]["message_id"] == "turn_1"
    assert records[1]["content"] == "Context window exceeded."
    assert records[1]["metadata"]["error"] == "context_length_exceeded"


def test_failed_turn_record_carries_its_error() -> None:
    lines = [
        _user_line("push the branch", id="msg_u1"),
        _text_response_line("Pushing now.", id="msg_t1"),
        _turn_meta_line(
            committed_msg_id="msg_t1",
            ui_meta={
                "content": "Pushing now.",
                "content_parts": [{"type": "text", "text": "Pushing now."}],
                "finish_reason": "error",
                "error": "The model service is temporarily unavailable.",
            },
        ),
    ]

    records = load_for_ui(lines, chat_id="chat_x")
    assert records[1]["finish_reason"] == "error"
    assert records[1]["error"] == "The model service is temporarily unavailable."
    assert records[1]["content"] == "Pushing now."


def test_turn_stopped_before_any_output_shows_no_model_note() -> None:
    # The stop path writes a note for the model when the turn said nothing;
    # the UI record keeps the turn's own (empty) content instead of that note.
    lines = [
        _user_line("run the tests", id="msg_u1"),
        _text_response_line("[The assistant stopped before completing this turn.]", id="msg_note"),
        _turn_meta_line(
            committed_msg_id="msg_note",
            ui_meta={"content": "", "content_parts": [], "finish_reason": "user_stopped"},
        ),
    ]

    records = load_for_ui(lines, chat_id="chat_x")
    assert records[1]["role"] == "assistant"
    assert records[1]["finish_reason"] == "user_stopped"
    assert records[1]["content"] == ""


def test_plan_saved_line_surfaces_as_plan_record() -> None:
    lines = [
        _user_line("draft a refactor plan", id="msg_u1"),
        _text_response_line("Plan saved.", id="msg_a1"),
        _turn_meta_line(committed_msg_id="msg_a1", ui_meta={"content": "Plan saved."}),
        {
            "kind": "plan_saved",
            "id": "plan_1",
            "ts": "2026-04-27T00:00:05Z",
            "slug": "refactor_cache",
            "name": "Refactor cache layer",
            "content": "# Refactor cache layer\n\nStep 1...\n",
        },
    ]
    records = load_for_ui(lines, chat_id="chat_x")
    plan_records = [r for r in records if r["role"] == "plan"]
    assert len(plan_records) == 1
    assert plan_records[0]["metadata"]["slug"] == "refactor_cache"
    assert plan_records[0]["metadata"]["name"] == "Refactor cache layer"
    assert "Step 1..." in plan_records[0]["content"]


def test_plan_saved_lines_do_not_split_one_assistant_turn() -> None:
    lines = [
        _user_line("draft and refine a plan", id="msg_u1"),
        _tool_call_line(
            tool_call_id="call-write",
            tool_name="write_plan",
            args={},
            id="msg_a1",
        ),
        {
            "kind": "plan_saved",
            "id": "plan_1",
            "ts": "2026-04-27T00:00:02Z",
            "slug": "demo_plan",
            "name": "Demo plan",
            "content": "Version one",
        },
        _tool_return_line(
            tool_call_id="call-write",
            tool_name="write_plan",
            content="Plan saved",
            id="msg_a2",
        ),
        _tool_call_line(
            tool_call_id="call-edit",
            tool_name="edit_plan",
            args={},
            id="msg_a3",
        ),
        {
            "kind": "plan_saved",
            "id": "plan_2",
            "ts": "2026-04-27T00:00:05Z",
            "slug": "demo_plan",
            "name": "Demo plan",
            "content": "Version two",
        },
        _tool_return_line(
            tool_call_id="call-edit",
            tool_name="edit_plan",
            content="Plan edited",
            id="msg_a4",
        ),
        _text_response_line("Ready for review.", id="msg_a5"),
        _turn_meta_line(
            committed_msg_id="msg_a5",
            ui_meta={"content": "Ready for review."},
        ),
    ]

    records = load_for_ui(lines, chat_id="chat_x")
    assistant_records = [record for record in records if record["role"] == "assistant"]

    assert len(assistant_records) == 1
    assert assistant_records[0]["message_id"] == "msg_a5"
    assert assistant_records[0]["content"] == "Ready for review."


def test_load_for_agent_round_trips_model_messages() -> None:
    user = ModelRequest(
        parts=[
            UserPromptPart(
                content=[
                    "hi",
                    ImageUrl(url="https://example.com/image.png", media_type="image/png"),
                ]
            )
        ]
    )
    assistant = ModelResponse(parts=[TextPart(content="hello there")])
    lines = [
        {"kind": "model_message", "id": "u1", "ts": "x", "payload": _dump([user])[0]},
        {"kind": "model_message", "id": "a1", "ts": "y", "payload": _dump([assistant])[0]},
        # turn_meta is ignored by load_for_agent
        _turn_meta_line(committed_msg_id="a1", ui_meta={"content": "hello there"}),
    ]
    decoded = load_for_agent(lines)
    assert len(decoded) == 2
    assert isinstance(decoded[0], ModelRequest)
    assert isinstance(decoded[1], ModelResponse)
    user_content = decoded[0].parts[0].content
    assert isinstance(user_content, list)
    assert user_content[0] == "hi"
    assert isinstance(user_content[1], ImageUrl)
    assert user_content[1].url == "https://example.com/image.png"


def test_load_for_agent_seals_dangling_tool_call() -> None:
    """History persisted by an older runtime may end in a deferred tool call
    with no return (a stop/crash while WAITING_FOR_APPROVAL). load_for_agent
    self-heals it so the agent loop never sees an unmatched tool_use."""
    lines = [
        _user_line("run it", id="u1"),
        _tool_call_line(tool_call_id="call-9", tool_name="run_shell", args={"cmd": "ls"}, id="a1"),
        # No tool_return_line — the turn was interrupted before it resolved.
    ]

    decoded = load_for_agent(lines)

    # The dangling call is now balanced by a synthetic denied ToolReturnPart.
    call_ids = {
        part.tool_call_id
        for msg in decoded
        if isinstance(msg, ModelResponse)
        for part in msg.parts
        if isinstance(part, ToolCallPart)
    }
    return_ids = {
        part.tool_call_id
        for msg in decoded
        if isinstance(msg, ModelRequest)
        for part in msg.parts
        if isinstance(part, ToolReturnPart)
    }
    assert call_ids == {"call-9"}
    assert call_ids <= return_ids


def test_load_for_agent_seals_mid_history_dangling_call_in_position() -> None:
    """A dangling tool call followed by a *new user turn* (not the end of
    history) is sealed in place — the tool_result must immediately follow the
    tool_use, not land at the very end of the conversation."""
    lines = [
        _user_line("do it", id="u1"),
        _tool_call_line(tool_call_id="call-1", tool_name="run_shell", args={"cmd": "ls"}, id="a1"),
        # No return — the turn was interrupted — then the user moved on.
        _user_line("actually, never mind", id="u2"),
    ]

    decoded = load_for_agent(lines)

    # user → response(tool_call) → one request holding the seal return and then
    # the next user turn (adjacent requests merge, as pydantic-ai merges them).
    assert [type(m).__name__ for m in decoded] == [
        "ModelRequest",
        "ModelResponse",
        "ModelRequest",
    ]
    seal, next_prompt = decoded[2].parts
    assert isinstance(seal, ToolReturnPart)
    assert seal.tool_call_id == "call-1"
    # The seal sits *before* the next user turn, not after it.
    assert isinstance(next_prompt, UserPromptPart)
    assert next_prompt.content == "actually, never mind"


@pytest.mark.asyncio
async def test_load_for_agent_preserves_partial_multi_tool_return_order_on_openai_wire() -> None:
    """A stopped multi-tool turn may persist only the results that completed.

    Kimi's OpenAI-compatible endpoint resolves unnamed ``role=tool`` messages
    by their position after the assistant's tool calls, so synthetic returns
    must be inserted in the original call order rather than before the real
    returns that already exist.
    """
    response = ModelResponse(
        parts=[
            ToolCallPart(
                tool_call_id="call-1",
                tool_name="first_tool",
                args={"value": 1},
            ),
            ToolCallPart(
                tool_call_id="call-2",
                tool_name="second_tool",
                args={"value": 2},
            ),
        ]
    )
    partial_returns = ModelRequest(
        parts=[
            ToolReturnPart(
                tool_call_id="call-1",
                tool_name="first_tool",
                content="completed",
            )
        ]
    )
    lines = [
        {"kind": "model_message", "id": "a1", "ts": "x", "payload": _dump([response])[0]},
        {
            "kind": "model_message",
            "id": "t1",
            "ts": "y",
            "payload": _dump([partial_returns])[0],
        },
    ]

    decoded = load_for_agent(lines)
    model = OpenAIChatModel(
        "strict-openai-compatible-model",
        provider=OpenAIProvider(api_key="test-key"),
    )
    try:
        mapped = await model._map_messages(decoded, ModelRequestParameters())
    finally:
        await model._provider.client.close()

    assistant = next(message for message in mapped if message["role"] == "assistant")
    call_ids = [call["id"] for call in assistant["tool_calls"]]
    return_ids = [message["tool_call_id"] for message in mapped if message["role"] == "tool"]

    assert call_ids == ["call-1", "call-2"]
    assert return_ids == call_ids


def test_model_switch_is_ui_only_history_marker():
    from local_runtime.persistence.chat.history_codec import load_for_agent, load_for_ui
    line = {'kind':'model_switch','id':'switch-request-1','ts':'2026-09-16T00:00:00Z','from_model':'private-coding','to_model':'private-work'}
    assert load_for_agent([line]) == []
    records = load_for_ui([line], chat_id='chat')
    assert len(records) == 1
    assert records[0]['role'] == 'status'
    assert records[0]['content'] == 'Switched model to private-work'


def test_runtime_events_project_to_readable_activity_without_hiding_user_xml():
    xml = '<runtime_context kind="task_notification" version="1"><output>private data</output></runtime_context>'
    user = _user_line(xml, id="user-xml")
    event = _user_line(xml, id="event-xml")
    event["ui"] = {"runtime_event": {
        "kind": "task_notification", "event_id": "event-1", "audience": "model",
        "summary": "Build completed (exit code 0).",
    }}
    lines = [user, _text_response_line("User XML stays visible."), event,
             _text_response_line("The build passed.")]
    records = load_for_ui(lines, chat_id="chat")
    assert [record["role"] for record in records] == ["user", "assistant", "status", "assistant"]
    assert records[0]["content"] == xml
    assert records[2]["content"] == "Build completed (exit code 0)."
    assert records[2]["metadata"]["kind"] == "runtime_event"
    assert records[2]["metadata"]["runtime_event"]["event_id"] == "event-1"
    assert load_for_agent(lines)[2].parts[0].content == xml


def test_wakeup_history_keeps_a_readable_marker_before_the_resumed_reply():
    xml = '<runtime_context kind="steering_wakeup" version="1"><info>Internal continuation</info></runtime_context>'
    wakeup = _user_line(xml, id="wakeup-input")
    wakeup["ui"] = {"runtime_event": {
        "kind": "steering_wakeup", "event_id": "wake-1", "audience": "model",
        "summary": "Resumed automatically after a task update.",
    }}
    lines = [wakeup, _text_response_line("The build passed.")]

    records = load_for_ui(lines, chat_id="chat")

    assert [record["role"] for record in records] == ["status", "assistant"]
    assert records[0]["content"] == "Resumed automatically after a task update."
    assert records[0]["metadata"]["runtime_event"]["kind"] == "steering_wakeup"
    assert xml not in str(records)
    assert load_for_agent(lines)[0].parts[0].content == xml
