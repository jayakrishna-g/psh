"""Gemini through pydantic-ai's GoogleModel, as the runtime builds it."""

from __future__ import annotations

import json

import httpx2
import pytest
from local_runtime.llm.clients import GeminiLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from pydantic_ai import Agent
from pydantic_ai.capabilities.web_search import WebSearch
from tests.agent_streams import stream_events

_CHUNK = {
    "candidates": [
        {"content": {"role": "model", "parts": [{"text": "hello"}]}, "finishReason": "STOP", "index": 0}
    ],
    "usageMetadata": {"promptTokenCount": 2, "candidatesTokenCount": 1, "totalTokenCount": 3},
}


@pytest.mark.asyncio
@pytest.mark.parametrize("model_name", ["gemini-2.5-flash", "gemini-3-pro-preview"])
async def test_web_search_stays_local_beside_function_tools(model_name: str) -> None:
    # GoogleModel can run web search provider-side, but Gemini before 3
    # rejects native and function tools in one request, and every chat has
    # both. GeminiModel had no native tools; the runtime keeps it that way.
    bodies: list[dict] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=f"data: {json.dumps(_CHUNK)}\r\n\r\n".encode(),
        )

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(handler)) as client:
        model = GeminiLlmClient(http_client_factory=lambda _provider_id: client).build_model(
            LlmProviderConfig(id="g", kind="google_gla", display_name="Gemini", api_key="k", models=[]),
            LlmModelConfig(llm_id=f"g:{model_name}", model_name=model_name),
            provider_preset("google_gla"),
        )
        agent = Agent(model, capabilities=[WebSearch(local="duckduckgo")])

        @agent.tool_plain
        def read_file(path: str) -> str:
            return path

        events = [event async for event in stream_events(agent, "hi")]

    assert model.profile["supported_native_tools"] == frozenset()
    assert type(events[-1]).__name__ == "AgentRunResultEvent"
    declared = [
        declaration["name"]
        for tool in bodies[-1]["tools"]
        for declaration in tool.get("functionDeclarations", [])
    ]
    assert "read_file" in declared and any("search" in name for name in declared)
    assert not any("googleSearch" in tool or "google_search" in tool for tool in bodies[-1]["tools"])


@pytest.mark.asyncio
async def test_a_provider_sdk_loads_off_the_event_loop(tmp_path, monkeypatch) -> None:
    # The Anthropic and Gemini SDKs load on first use and take seconds to
    # import; the registry imports them on a worker thread.
    import sys
    import threading

    from local_runtime.llm.registry import LlmRegistry

    (tmp_path / "cairnly_fake_provider_sdk.py").write_text(
        "import threading\nIMPORTED_ON = threading.current_thread()\n", encoding="utf-8"
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.delitem(sys.modules, "cairnly_fake_provider_sdk", raising=False)

    class Client:
        sdk_modules = ("cairnly_fake_provider_sdk",)

        def build_model(self, provider, model, preset):
            return sys.modules["cairnly_fake_provider_sdk"].IMPORTED_ON

    registry = LlmRegistry.__new__(LlmRegistry)
    monkeypatch.setattr(registry, "_client_for_provider", lambda provider, preset: Client())
    imported_on = await registry._build_model(None, None, None)
    assert imported_on is not threading.main_thread()
    monkeypatch.delitem(sys.modules, "cairnly_fake_provider_sdk")
