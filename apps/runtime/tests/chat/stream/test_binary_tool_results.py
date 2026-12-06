from __future__ import annotations

import json

import pytest
from local_runtime.chat.stream.events import from_wire
from local_runtime.chat.stream.turn_log import TurnLog
from pydantic_ai.messages import (
    BinaryContent,
    FunctionToolResultEvent,
    ImageUrl,
    NativeToolReturnPart,
    ToolReturnPart,
)
from cairnly_sdk.client.event_translator import StreamEventTranslator
from cairnly_sdk.client.session import StreamSessionState, apply_event


@pytest.mark.asyncio
async def test_binary_function_tool_result_is_json_safe_for_runtime_stream(
    tmp_path,
) -> None:
    content = BinaryContent(
        data=b"%PDF-1.7\n" + (b"x" * 32),
        media_type="application/pdf",
    )
    event = FunctionToolResultEvent(
        ToolReturnPart(
            tool_name="web_fetch",
            tool_call_id="call-pdf",
            content=content,
        )
    )

    translator = StreamEventTranslator("chat_service")
    wire_events = await translator.translate(event)

    assert wire_events == [
        {
            "type": "tool_result",
            "call_id": "call-pdf",
            "name": "web_fetch",
            "output": {
                "type": "binary_content",
                "media_type": "application/pdf",
                "size_bytes": 41,
                "identifier": content.identifier,
                "format": "pdf",
            },
        }
    ]
    json.dumps(wire_events[0])
    TurnLog(tmp_path / "turn.jsonl").append(from_wire(wire_events[0]))

    state = apply_event(
        StreamSessionState(chat_id="chat-1"),
        "tool_result",
        wire_events[0],
    )
    state.model_dump_json()


@pytest.mark.asyncio
async def test_binary_builtin_tool_return_is_json_safe() -> None:
    content = BinaryContent(data=b"PNG-ish", media_type="image/png")
    part = NativeToolReturnPart(
        tool_name="web_fetch",
        tool_call_id="call-image",
        content=content,
    )

    translator = StreamEventTranslator("chat_service")
    wire_events = [event async for event in translator.handle_builtin_tool_return(part)]

    assert wire_events[0]["output"] == {
        "type": "binary_content",
        "media_type": "image/png",
        "size_bytes": 7,
        "identifier": content.identifier,
        "format": "png",
    }
    json.dumps(wire_events[0])


@pytest.mark.asyncio
async def test_image_url_function_tool_result_is_json_safe_for_runtime_stream() -> None:
    image = ImageUrl(
        url="https://example.test/image.png",
        media_type="image/png",
        identifier="web_fetch_image",
    )
    event = FunctionToolResultEvent(
        ToolReturnPart(
            tool_name="web_fetch",
            tool_call_id="call-image",
            content=image,
        )
    )

    translator = StreamEventTranslator("chat_service")
    wire_events = await translator.translate(event)

    assert wire_events == [
        {
            "type": "tool_result",
            "call_id": "call-image",
            "name": "web_fetch",
            "output": {
                "type": "image_url",
                "url": "https://example.test/image.png",
                "media_type": "image/png",
                "identifier": "web_fetch_image",
            },
        }
    ]
    json.dumps(wire_events[0])
