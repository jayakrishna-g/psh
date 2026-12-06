"""Real HTTP -> Runtime turn -> real tools, wire events and persisted history."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from local_runtime.chat.agent import ChatAgentState
from local_runtime.llm.clients import CairnlyGatewayLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.network.http import shutdown_runtime_transport

from tests.integration.test_turn_e2e import _build_turn_agent


@pytest.mark.asyncio
async def test_gateway_reasoning_tool_loop_streams_and_persists(seeded, tmp_path):
    requests = []
    headers = []

    async def completion(request):
        body = await request.json()
        requests.append(body)
        headers.append(request.headers.get("Authorization"))
        if len(requests) <= 2:
            index = len(requests)
            delta = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": f"write-{index}",
                        "type": "function",
                        "function": {
                            "name": "write",
                            "arguments": json.dumps(
                                {
                                    "path": f"file-{index}.txt",
                                    "content": f"saved {index}",
                                }
                            ),
                        },
                    }
                ]
            }
            if index == 1:
                delta["reasoning_content"] = "Write both files."
            finish = "tool_calls"
        else:
            assistant = [
                m for m in body["messages"] if m["role"] == "assistant" and m.get("tool_calls")
            ]
            if any("reasoning_content" not in m for m in assistant):
                return web.json_response(
                    {"error": {"message": "Missing reasoning_content"}}, status=400
                )
            delta, finish = {"content": "Both files are ready."}, "stop"
        chunk = {
            "id": f"turn-{len(requests)}",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "private-coding",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        return web.Response(
            text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n", content_type="text/event-stream"
        )

    app = web.Application()
    app.router.add_post("/llm/v1/chat/completions", completion)
    await shutdown_runtime_transport()
    try:
        async with TestServer(app) as server:
            adapter = CairnlyGatewayLlmClient(
                gateway_url=str(server.make_url("/")).rstrip("/"),
                auth=SimpleNamespace(load_access_token=AsyncMock(return_value="test-user-session")),
                catalog_models=AsyncMock(return_value=[]),
            )
            try:
                model = adapter.build_model(
                    LlmProviderConfig(
                        id="gateway", kind="openai", display_name="Gateway", models=[]
                    ),
                    LlmModelConfig(llm_id="private-coding", model_name="private-coding"),
                    provider_preset("openai"),
                )
                workspace = tmp_path / "workspace"
                workspace.mkdir()
                agent = _build_turn_agent(seeded, workspace, SimpleNamespace(model=model))
                events = [
                    event async for event in agent.run_turn(prompt="Write two files and confirm.")
                ]
            finally:
                await adapter.aclose()
    finally:
        await shutdown_runtime_transport()

    assert len(requests) == 3
    assert headers == ["Bearer test-user-session"] * 3
    assert (workspace / "file-1.txt").read_text() == "saved 1"
    assert (workspace / "file-2.txt").read_text() == "saved 2"
    assistant = [
        m for m in requests[-1]["messages"] if m["role"] == "assistant" and m.get("tool_calls")
    ]
    assert [m["reasoning_content"] for m in assistant] == ["Write both files.", ""]
    assert not [event for event in events if event.get("type") == "error"]
    assert events[-1]["type"] == "done"
    assert agent.state == ChatAgentState.IDLE
    history = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    assert "Both files are ready." in str(history)
