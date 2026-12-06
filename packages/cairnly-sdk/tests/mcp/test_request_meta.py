"""``request_meta`` reads the identity callers forward in ``_meta`` on both
FastMCP majors: a pydantic ``Meta`` model on FastMCP 3, a plain dict on 4."""

from __future__ import annotations

from typing import Any

import pytest
from fastmcp import Client, Context, FastMCP

from cairnly_sdk.mcp import request_meta


@pytest.mark.asyncio
async def test_request_meta_returns_the_callers_keys() -> None:
    server = FastMCP("request-meta-test")
    seen: dict[str, Any] = {}

    @server.tool()
    async def probe(ctx: Context) -> str:
        seen["implicit"] = request_meta()
        seen["explicit"] = request_meta(ctx)
        return "ok"

    async with Client(server) as client:
        await client.call_tool("probe", {}, meta={"chat_id": "chat-1", "user_id": "user-1"})

    for meta in (seen["implicit"], seen["explicit"]):
        assert meta["chat_id"] == "chat-1"
        assert meta["user_id"] == "user-1"


def test_request_meta_outside_a_request_is_empty() -> None:
    assert request_meta() == {}
