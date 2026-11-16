"""Anthropic (an httpx2-only SDK from 1.x) on the runtime's LLM egress client."""

from __future__ import annotations

import json

import httpx2
import pytest
from local_runtime.llm.clients import AnthropicLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import LLM_HTTP_TIMEOUT, make_llm_http_client
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from pydantic_ai import Agent
from tests.agent_streams import stream_events

_MESSAGE = {
    "id": "msg_1",
    "type": "message",
    "role": "assistant",
    "model": "claude-test",
    "content": [{"type": "text", "text": "hello from claude"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": {"input_tokens": 3, "output_tokens": 4},
}


def _sse(events: list[dict]) -> bytes:
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


_STREAM = _sse(
    [
        {"type": "message_start", "message": {**_MESSAGE, "content": [], "stop_reason": None}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "hello "}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "streamed"}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 4}},
        {"type": "message_stop"},
    ]
)


def _model(http_client: httpx2.AsyncClient):
    return AnthropicLlmClient(http_client_factory=lambda _provider_id: http_client).build_model(
        LlmProviderConfig(
            id="anthropic", kind="anthropic", display_name="Anthropic", api_key="test-key", models=[]
        ),
        LlmModelConfig(llm_id="anthropic:claude-test", model_name="claude-test"),
        provider_preset("anthropic"),
    )


async def _no_sleep(_seconds: float) -> None:
    return None


@pytest.mark.asyncio
async def test_anthropic_requests_and_streams_go_through_the_egress_client() -> None:
    seen: list[httpx2.Request] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        body = json.loads(request.content)
        if body.get("stream"):
            return httpx2.Response(
                200, headers={"content-type": "text/event-stream"}, content=_STREAM
            )
        return httpx2.Response(200, json=_MESSAGE)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=_no_sleep
    ) as client:
        agent = Agent(_model(client))
        result = await agent.run("hi")
        events = [event async for event in stream_events(agent, "hi")]

    assert result.output == "hello from claude"
    final = [e for e in events if type(e).__name__ == "AgentRunResultEvent"]
    assert final and final[0].result.output == "hello streamed"
    assert len(seen) == 2
    assert all(r.url.path.endswith("/messages") for r in seen)
    assert all(r.headers["x-api-key"] == "test-key" for r in seen)


@pytest.mark.asyncio
async def test_anthropic_requests_keep_the_egress_clients_timeout() -> None:
    # anthropic>=1 sends its default timeout with every request, and takes it
    # from the client it is given: without one, a stalled stream hung the turn.
    timeouts: list[dict] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        timeouts.append(request.extensions["timeout"])
        return httpx2.Response(200, json=_MESSAGE)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=_no_sleep
    ) as client:
        await Agent(_model(client)).run("hi")

    assert timeouts == [LLM_HTTP_TIMEOUT.as_dict()]
    assert all(value is not None for value in timeouts[0].values())
