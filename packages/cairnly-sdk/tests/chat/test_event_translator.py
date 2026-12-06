"""Tests for StreamEventTranslator — pydantic-ai native events → ws_protocol dicts.

Verifies that all event types are correctly translated to the canonical
Socket.IO wire format (call_id, name, text, output, arguments) and that
persistence data is accumulated correctly for committed_message assembly.
"""

from __future__ import annotations

import warnings
from unittest.mock import MagicMock

import pytest
from pydantic_ai import Agent, AgentRunResultEvent
from pydantic_ai.messages import (
    FunctionToolResultEvent,
    PartDeltaEvent,
    PartStartEvent,
    TextPartDelta,
    ThinkingPartDelta,
    ToolCallPart,
    ToolCallPartDelta,
    ToolReturnPart,
)
from pydantic_ai.models.test import TestModel

from cairnly_sdk.client.event_translator import (
    NativeToolCallPart,
    NativeToolReturnPart,
    StreamEventTranslator,
)


@pytest.fixture
def translator() -> StreamEventTranslator:
    return StreamEventTranslator("test_service")


def _text_delta(content: str) -> PartDeltaEvent:
    return PartDeltaEvent(index=0, delta=TextPartDelta(content_delta=content))


def _thinking_delta(content: str) -> PartDeltaEvent:
    return PartDeltaEvent(index=0, delta=ThinkingPartDelta(content_delta=content))


def _tool_call_start(tool_call_id: str, tool_name: str) -> PartStartEvent:
    return PartStartEvent(index=0, part=ToolCallPart(tool_name=tool_name, tool_call_id=tool_call_id, args=None))


def _tool_call_delta(tool_call_id: str, args_delta: str) -> PartDeltaEvent:
    return PartDeltaEvent(index=0, delta=ToolCallPartDelta(args_delta=args_delta, tool_call_id=tool_call_id))


def _tool_result(tool_call_id: str, tool_name: str, content: str) -> FunctionToolResultEvent:
    return FunctionToolResultEvent(
        ToolReturnPart(tool_name=tool_name, tool_call_id=tool_call_id, content=content),
    )


async def test_execute_handoff_identity_survives_wire_and_committed_parts(translator):
    await translator.translate(_tool_call_start("exec-1", "execute"))
    events = await translator.translate(FunctionToolResultEvent(part=ToolReturnPart(
        tool_name="execute", tool_call_id="exec-1", content="Continuing in a shell.",
        metadata={"shell_id": "bg_1"},
    )))
    assert events[0]["shell_id"] == "bg_1"
    _, parts = translator.build_committed_parts()
    result = next(part for part in parts if part["type"] == "tool-result")
    assert result["shell_id"] == "bg_1"


def _final_result(output: str, input_tokens: int = 10, output_tokens: int = 20) -> AgentRunResultEvent:
    mock_result = MagicMock()
    mock_result.output = output
    mock_result.usage = MagicMock(
        input_tokens=input_tokens, output_tokens=output_tokens,
        total_tokens=input_tokens + output_tokens,
    )
    return AgentRunResultEvent(result=mock_result)


# ===================================================================
# Text deltas
# ===================================================================


class TestTextDelta:
    async def test_text_delta_emits_wire_event(self, translator: StreamEventTranslator):
        events = await translator.translate(_text_delta("Hello"))
        assert events == [{"type": "text_delta", "text": "Hello"}]

    async def test_empty_text_delta_skipped(self, translator: StreamEventTranslator):
        events = await translator.translate(_text_delta(""))
        assert events == []

    async def test_text_accumulated_for_persistence(self, translator: StreamEventTranslator):
        await translator.translate(_text_delta("Hello"))
        await translator.translate(_text_delta(" world"))
        content, parts = translator.build_committed_parts()
        assert "Hello world" in content


# ===================================================================
# Tool calls
# ===================================================================


class TestToolCalls:
    async def test_tool_call_start(self, translator: StreamEventTranslator):
        wire_events = await translator.translate(_tool_call_start("tc-1", "search"))
        tool_calls = [e for e in wire_events if e["type"] == "tool_call"]
        assert len(tool_calls) == 1
        assert tool_calls[0]["call_id"] == "tc-1"
        assert tool_calls[0]["name"] == "search"

    async def test_tool_call_delta(self, translator: StreamEventTranslator):
        await translator.translate(_tool_call_start("tc-1", "search"))
        events = await translator.translate(_tool_call_delta("tc-1", '{"q":'))
        assert len(events) == 1
        assert events[0]["type"] == "tool_call_args_delta"
        assert events[0]["call_id"] == "tc-1"
        assert events[0]["arguments"] == '{"q":'

    async def test_tool_result(self, translator: StreamEventTranslator):
        await translator.translate(_tool_call_start("tc-1", "search"))
        events = await translator.translate(_tool_result("tc-1", "search", "found"))
        assert len(events) == 1
        assert events[0]["type"] == "tool_result"
        assert events[0]["call_id"] == "tc-1"
        assert events[0]["output"] == "found"

    async def test_tool_calls_in_content_parts(self, translator: StreamEventTranslator):
        await translator.translate(_tool_call_start("tc-1", "search"))
        await translator.translate(_tool_call_delta("tc-1", '{"q":"hi"}'))
        await translator.translate(_tool_result("tc-1", "search", "found it"))

        _, parts = translator.build_committed_parts()
        tool_call_parts = [p for p in parts if p.get("type") == "tool-call"]
        tool_result_parts = [p for p in parts if p.get("type") == "tool-result"]
        assert len(tool_call_parts) == 1
        assert tool_call_parts[0]["toolCallId"] == "tc-1"
        assert tool_call_parts[0]["toolName"] == "search"
        assert len(tool_result_parts) == 1


# ===================================================================
# Builtin (inner-agent) tools
# ===================================================================


class TestBuiltinTools:
    async def test_builtin_tool_call_emits_as_tool_call(self, translator: StreamEventTranslator):
        part = MagicMock(spec=NativeToolCallPart)
        part.tool_call_id = "btc-1"
        part.tool_name = "inner_search"
        part.args = "{}"
        part.part_kind = "builtin-tool-call"
        event = PartStartEvent(index=0, part=part)
        wire_events = await translator.translate(event)
        tool_calls = [e for e in wire_events if e["type"] == "tool_call"]
        assert len(tool_calls) == 1
        assert tool_calls[0]["call_id"] == "btc-1"
        assert tool_calls[0]["name"] == "inner_search"

    async def test_builtin_tool_result_emits_as_tool_result(self, translator: StreamEventTranslator):
        # First the call
        call_part = MagicMock(spec=NativeToolCallPart)
        call_part.tool_call_id = "btc-1"
        call_part.tool_name = "inner_search"
        call_part.args = "{}"
        call_part.part_kind = "builtin-tool-call"
        await translator.translate(PartStartEvent(index=0, part=call_part))

        # Then the result
        result_part = MagicMock(spec=NativeToolReturnPart)
        result_part.tool_call_id = "btc-1"
        result_part.tool_name = "inner_search"
        result_part.content = "ok"
        result_part.part_kind = "builtin-tool-return"
        events = await translator.translate(PartStartEvent(index=0, part=result_part))
        assert len(events) == 1
        assert events[0]["type"] == "tool_result"
        assert events[0]["output"] == "ok"


# ===================================================================
# Reasoning
# ===================================================================


class TestReasoning:
    async def test_reasoning_delta(self, translator: StreamEventTranslator):
        events = await translator.translate(_thinking_delta("thinking..."))
        assert events == [{"type": "reasoning_delta", "text": "thinking..."}]

    async def test_reasoning_in_content_parts(self, translator: StreamEventTranslator):
        await translator.translate(_thinking_delta("step 1"))
        await translator.translate(_thinking_delta(" step 2"))
        _, parts = translator.build_committed_parts()
        reasoning_parts = [p for p in parts if p.get("type") == "reasoning"]
        assert len(reasoning_parts) >= 1


# ===================================================================
# FinalResult and errors
# ===================================================================


class TestFinalAndError:
    async def test_usage_boundary_event_passthrough(self, translator: StreamEventTranslator):
        event = {
            "type": "usage",
            "_request_usage": True,
            "input_tokens": 11,
            "output_tokens": 3,
            "total_tokens": 14,
        }
        assert await translator.translate(event) == [event]

    async def test_final_result_captures_usage(self, translator: StreamEventTranslator):
        await translator.translate(_text_delta("Hello"))
        events = await translator.translate(_final_result("Hello"))
        assert events == [
            {
                "type": "usage",
                "input_tokens": 10,
                "output_tokens": 20,
                "total_tokens": 30,
            }
        ]
        content, _ = translator.build_committed_parts()
        assert content == "Hello"
        assert translator.persisted.usage["input_tokens"] == 10

    async def test_final_result_fallback_when_no_text_deltas(self, translator: StreamEventTranslator):
        events = await translator.translate(_final_result("Fallback content"))
        assert events == [
            {
                "type": "usage",
                "input_tokens": 10,
                "output_tokens": 20,
                "total_tokens": 30,
            }
        ]
        content, _ = translator.build_committed_parts()
        assert content == "Fallback content"

    @pytest.mark.parametrize("library", ["httpx", "httpx2"])
    async def test_an_unwrapped_http_status_error_keeps_its_status(
        self, translator: StreamEventTranslator, library: str
    ):
        # openai>=3 lets a status error raised by the HTTP transport through
        # unwrapped; the status and body must still reach the wire event. The
        # providers run on httpx2; callers may still hand them httpx clients.
        http = pytest.importorskip(library)
        request = http.Request("POST", "https://gateway.example/v1/chat/completions")
        response = http.Response(503, json={"error": {"type": "overloaded"}}, request=request)
        error = http.HTTPStatusError("Server error '503'", request=request, response=response)

        events = [event async for event in translator.on_error(error)]

        assert events[0]["status_code"] == 503
        assert events[0]["error_body"] == {"error": {"type": "overloaded"}}

    async def test_final_result_usage_from_a_real_run(self, translator: StreamEventTranslator):
        # A real run result, not a mock: ``usage`` is a property, and reading
        # it must not warn.
        result = await Agent(TestModel(custom_output_text="done")).run("hi")
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            events = await translator.translate(AgentRunResultEvent(result=result))
        assert [event["type"] for event in events] == ["usage"]
        assert events[0]["total_tokens"] > 0


# ===================================================================
# Full conversation flow
# ===================================================================


class TestFullFlow:
    async def test_text_with_tool_call_flow(self, translator: StreamEventTranslator):
        all_events = []

        all_events.extend(await translator.translate(_text_delta("Let me search. ")))
        all_events.extend(await translator.translate(_tool_call_start("tc-1", "web_search")))
        all_events.extend(await translator.translate(_tool_call_delta("tc-1", '{"query": "test"}')))
        all_events.extend(await translator.translate(_tool_result("tc-1", "web_search", "42 results")))
        all_events.extend(await translator.translate(_text_delta("Found 42 results.")))
        all_events.extend(await translator.translate(_final_result("Let me search. Found 42 results.")))

        types = [e["type"] for e in all_events]
        assert "text_delta" in types
        assert "tool_call" in types
        assert "tool_call_args_delta" in types
        assert "tool_result" in types

        content, parts = translator.build_committed_parts()
        assert "42 results" in content
        part_types = [p["type"] for p in parts]
        assert "tool-call" in part_types
        assert "tool-result" in part_types
        assert "text" in part_types
