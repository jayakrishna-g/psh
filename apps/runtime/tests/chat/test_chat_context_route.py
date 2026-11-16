from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.chat.http_router import router


def _app(workspace: str, context_info: dict | None) -> FastAPI:
    app = FastAPI()
    app.state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(
            get_chat=AsyncMock(return_value=object()),
            get_chat_workspace_id=AsyncMock(return_value=workspace),
        ),
        message_store=SimpleNamespace(latest_segment_context_info=AsyncMock(return_value=context_info)),
    )
    app.include_router(router)
    return app


async def _get(app: FastAPI) -> httpx.Response:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        return await client.get("/api/workspaces/ws1/chats/chat1/context")


@pytest.mark.asyncio
async def test_the_context_route_describes_the_chats_last_measured_request() -> None:
    info = {
        "tokens": 60_000,
        "context_window": 1_000_000,
        "breakdown": {
            "calibration": 1.0,
            "auto_compact_tokens": 850_000,
            "request_tokens": 60_000,
            "cached_tokens": 58_000,
            "system_prompt": 9_000,
            "skills": 9_700,
            "system_tools": 12_000,
            "system_tool_count": 51,
            "mcp_servers": [{"server": "desktop_mcp", "tools": 26, "tokens": 3_300}],
        },
    }

    response = await _get(_app("ws1", info))

    assert response.status_code == 200
    body = response.json()
    assert body["measured"] is True
    assert body["used_tokens"] == 60_000
    assert body["auto_compact_tokens"] == 850_000
    assert (body["request_tokens"], body["cached_tokens"]) == (60_000, 58_000)
    assert {row["id"]: row["tokens"] for row in body["categories"]} == {
        "messages": 60_000 - (9_000 + 9_700 + 12_000 + 3_300),
        "system_prompt": 9_000,
        "skills": 9_700,
        "system_tools": 12_000,
        "mcp_tools": 3_300,
    }
    assert body["mcp_servers"] == [{"server": "desktop_mcp", "tools": 26, "tokens": 3_300}]


@pytest.mark.asyncio
async def test_the_context_route_is_scoped_to_the_chats_workspace() -> None:
    response = await _get(_app("other", {"tokens": 1}))
    assert response.status_code == 403
