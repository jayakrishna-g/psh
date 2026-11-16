"""OpenAI-compatible history sent through the Runtime's gateway model."""

from __future__ import annotations

import json

import httpx2
import pytest
from local_runtime.gateway.llm import StreamingOpenAIChatModel
from local_runtime.llm.clients import _openai_profile
from local_runtime.llm.schemas import LlmModelConfig
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    ThinkingPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.providers.openai import OpenAIProvider


@pytest.mark.asyncio
async def test_gateway_backfills_reasoning_for_current_turn_tool_calls():
    """Tool messages without thinking still need the current turn's reasoning field."""
    sent = []

    def upstream(request):
        body = json.loads(request.content)
        sent.append(body)
        assistant = [m for m in body["messages"] if m["role"] == "assistant"]
        if "reasoning_content" not in assistant[-1]:
            return httpx2.Response(400, json={"error": {"message": "Missing reasoning_content"}})
        chunk = {
            "id": "response",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "private-coding",
            "choices": [{"index": 0, "delta": {"content": "Finished."}, "finish_reason": "stop"}],
        }
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        model = StreamingOpenAIChatModel(
            "private-coding",
            provider=OpenAIProvider(
                base_url="https://gateway.test/v1", api_key="synthetic", http_client=client
            ),
            profile=_openai_profile(
                LlmModelConfig(llm_id="private-coding", model_name="private-coding")
            ),
        )
        response = await model.request(
            [
                ModelRequest(parts=[UserPromptPart("Read both files.")]),
                ModelResponse(
                    parts=[
                        ThinkingPart(
                            "Read the first file.", id="reasoning_content", provider_name="openai"
                        ),
                        ToolCallPart("read", {"path": "a"}, tool_call_id="a"),
                    ]
                ),
                ModelRequest(parts=[ToolReturnPart("read", "first file", tool_call_id="a")]),
                ModelResponse(parts=[ToolCallPart("read", {"path": "b"}, tool_call_id="b")]),
                ModelRequest(parts=[ToolReturnPart("read", "second file", tool_call_id="b")]),
            ],
            None,
            ModelRequestParameters(),
        )

    assert response.parts[0].content == "Finished."
    assert len(sent) == 1
    assistant = [m for m in sent[0]["messages"] if m["role"] == "assistant"]
    assert [m["reasoning_content"] for m in assistant] == ["Read the first file.", ""]
