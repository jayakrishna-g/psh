"""GET .../chats/{id}/history: the turns before a cursor, 409 once it is stale."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.chat.http_router import router
from local_runtime.persistence.chat.ui_window import (
    HistoryCursor,
    HistoryWindow,
    StaleHistoryCursor,
)

_USER_LINE = {
    "kind": "model_message",
    "id": "msg_1",
    "ts": "2026-10-20T00:00:00+00:00",
    "payload": {"kind": "request", "parts": [{"part_kind": "user-prompt", "content": "hello"}]},
    "_segment_seq": 0,
    "_segment_is_active": True,
}


def _app(get_chat: AsyncMock, get_ui_window: AsyncMock) -> FastAPI:
    app = FastAPI()
    app.state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(get_chat=get_chat, get_ui_window=get_ui_window),
        chat_meta_store=SimpleNamespace(load=lambda **_: None),
    )
    app.include_router(router)
    return app


async def _get(app: FastAPI, path: str) -> httpx.Response:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        return await client.get(path)


@pytest.mark.asyncio
async def test_history_page_returns_records_and_the_next_cursor() -> None:
    window = AsyncMock(return_value=HistoryWindow(lines=[dict(_USER_LINE)], before=HistoryCursor(0, 10, "msg_0")))
    app = _app(AsyncMock(return_value=SimpleNamespace(chat_id="chat1")), window)
    response = await _get(app, "/api/workspaces/ws1/chats/chat1/history?before=0:99:msg_2&turns=4")
    assert response.status_code == 200
    body = response.json()
    assert [record["content"] for record in body["messages"]] == ["hello"]
    assert body["before"] == "0:10:msg_0"
    window.assert_awaited_once_with("chat1", turns=4, before="0:99:msg_2")


@pytest.mark.asyncio
async def test_stale_cursor_is_a_conflict() -> None:
    app = _app(
        AsyncMock(return_value=SimpleNamespace(chat_id="chat1")),
        AsyncMock(side_effect=StaleHistoryCursor("History changed since the cursor was issued")),
    )
    response = await _get(app, "/api/workspaces/ws1/chats/chat1/history?before=0:99:msg_2")
    assert response.status_code == 409


@pytest.mark.asyncio
async def test_unknown_chat_is_not_found() -> None:
    window = AsyncMock()
    app = _app(AsyncMock(side_effect=KeyError("chat1")), window)
    response = await _get(app, "/api/workspaces/ws1/chats/chat1/history?before=0:99:msg_2")
    assert response.status_code == 404
    window.assert_not_awaited()
