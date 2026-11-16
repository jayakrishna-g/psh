from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.chat.http_router import router


@pytest.mark.asyncio
@pytest.mark.parametrize("workspace, failure, expected", [
    ("ws1", None, 200),
    ("other", None, 403),
    ("ws1", ValueError("Chat is busy"), 409),
    ("ws1", TimeoutError(), 504),
])
async def test_compact_route_enforces_workspace_and_reports_outcome(workspace, failure, expected):
    compact = AsyncMock(return_value={"status": "completed"}, side_effect=failure)
    app = FastAPI()
    app.state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(
            get_chat=AsyncMock(return_value=object()),
            get_chat_workspace_id=AsyncMock(return_value=workspace),
        ),
        compact_chat=compact,
    )
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/api/workspaces/ws1/chats/chat1/compact")
    assert response.status_code == expected
    if expected == 403:
        compact.assert_not_awaited()
    else:
        compact.assert_awaited_once_with("chat1")
    if expected == 200:
        assert response.json() == {"status": "completed"}
