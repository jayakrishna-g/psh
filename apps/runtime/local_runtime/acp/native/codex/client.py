"""A connection to ``codex app-server``: Codex's own JSON-RPC protocol (v2).

Only what Cairnly uses is wrapped here; the rest of the protocol (see
``codex app-server generate-json-schema --experimental``) stays reachable
through :meth:`CodexAppServer.request`. Cairnly opts into the experimental API for
dynamic tools: tools Cairnly defines when a thread starts, which Codex calls back
(``item/tool/call``) instead of reaching them over MCP.
"""

from __future__ import annotations

import asyncio
from typing import Any

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.native.jsonrpc import (
    JsonRpcConnection,
    NotificationHandler,
    RequestHandler,
)

CLIENT_INFO = {"name": "cairnly", "title": "Cairnly", "version": "1"}


class CodexAppServer:
    def __init__(
        self,
        config: AcpHarnessConfig,
        *,
        on_request: RequestHandler | None = None,
        on_notification: NotificationHandler | None = None,
    ) -> None:
        self.config = config
        kwargs: dict[str, Any] = {}
        if on_request is not None:
            kwargs["on_request"] = on_request
        if on_notification is not None:
            kwargs["on_notification"] = on_notification
        self._connection = JsonRpcConnection(config, **kwargs)
        self.initialize_result: dict[str, Any] = {}

    @property
    def alive(self) -> bool:
        return self._connection.alive

    async def __aenter__(self) -> CodexAppServer:
        await self.start()
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    async def start(self) -> None:
        await self._connection.start()
        try:
            self.initialize_result = (
                await self._control(
                    "initialize",
                    {"clientInfo": CLIENT_INFO, "capabilities": {"experimentalApi": True}},
                )
                or {}
            )
            await self._connection.notify("initialized")
        except BaseException:
            await self.close()
            raise

    async def close(self) -> None:
        await self._connection.close()

    async def request(self, method: str, params: Any = None) -> Any:
        """Any app-server method, waiting as long as it takes (a turn's start, say)."""
        return await self._connection.request(method, params)

    async def _control(self, method: str, params: Any = None) -> Any:
        """A method that answers at once (setup, listings): bounded by the request timeout."""
        return await asyncio.wait_for(
            self._connection.request(method, params), self.config.request_timeout
        )

    async def models(self) -> list[dict[str, Any]]:
        models: list[dict[str, Any]] = []
        cursor: str | None = None
        while True:
            page = await self._control("model/list", {"cursor": cursor} if cursor else {}) or {}
            models.extend(model for model in page.get("data") or [] if isinstance(model, dict))
            cursor = page.get("nextCursor")
            if not cursor:
                return models

    async def account(self) -> dict[str, Any]:
        return await self._control("account/read", {"refreshToken": False}) or {}

    async def start_thread(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self._control("thread/start", params) or {}

    async def resume_thread(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self._control("thread/resume", params) or {}

    async def start_turn(self, params: dict[str, Any]) -> dict[str, Any]:
        return await self._control("turn/start", params) or {}

    async def interrupt_turn(self, thread_id: str, turn_id: str) -> None:
        await self._control("turn/interrupt", {"threadId": thread_id, "turnId": turn_id})
