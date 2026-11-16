from __future__ import annotations

import json

import httpx
import pytest
from local_runtime.llm.clients import OpenAICompatibleLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from pydantic import BaseModel
from pydantic_ai import Agent
from pydantic_ai.exceptions import ModelHTTPError


class StructuredSummary(BaseModel):
    """Any structured output: it makes the agent require a tool call."""

    title: str
    points: list[str]


@pytest.mark.parametrize("error_format", ["json", "sse"])
async def test_provider_tool_choice_rejection_propagates_without_rewriting_the_request(error_format):
    requests = []
    error = {"error": {
        "type": "invalid_request_error",
        "message": "The tool_choice parameter does not support being set to required or object in thinking mode",
    }}

    def respond(request):
        requests.append(json.loads(request.content))
        if error_format == "sse":
            return httpx.Response(400, text=f"data: {json.dumps(error)}")
        return httpx.Response(400, json=error)

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        model = OpenAICompatibleLlmClient(http_client_factory=lambda _: client).build_model(
            LlmProviderConfig(
                id="custom", kind="openai_compatible", display_name="Custom",
                base_url="https://provider.test/v1", api_key="test-key",
            ),
            LlmModelConfig(llm_id="custom:configured-model", model_name="configured-model"),
            provider_preset("openai_compatible"),
        )
        with pytest.raises(ModelHTTPError) as failure:
            await Agent(model, output_type=StructuredSummary).run("Summarize the notes.")

    assert failure.value.status_code == 400
    assert [request["tool_choice"] for request in requests] == ["required"]
