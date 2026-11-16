"""Private ASGI transport that preserves A2A SSE streaming and backpressure."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx2
from starlette.types import Message


class _QueueStream(httpx2.AsyncByteStream):
    def __init__(
        self,
        queue: asyncio.Queue[bytes | BaseException | None],
        task: asyncio.Task[None],
        disconnected: asyncio.Event,
    ) -> None:
        self.queue, self.task, self.disconnected = queue, task, disconnected

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while True:
            chunk = await self.queue.get()
            if isinstance(chunk, BaseException):
                raise chunk
            if chunk is None:
                return
            yield chunk

    async def aclose(self) -> None:
        self.disconnected.set()
        if not self.task.done():
            self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)


class AdapterTransport(httpx2.ASGITransport):
    """Only streaming RPCs need the queue; ordinary RPCs use HTTPX's transport."""

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        body = await request.aread()
        try:
            streaming = json.loads(body).get("method") in {
                "SendStreamingMessage",
                "SubscribeToTask",
            }
        except (ValueError, AttributeError):
            streaming = False
        if not streaming:
            return await super().handle_async_request(request)
        queue: asyncio.Queue[bytes | BaseException | None] = asyncio.Queue(maxsize=16)
        headers = asyncio.get_running_loop().create_future()
        disconnected = asyncio.Event()
        received = False
        ended = False

        async def receive() -> dict[str, Any]:
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": body, "more_body": False}
            await disconnected.wait()
            return {"type": "http.disconnect"}

        async def send(message: Message) -> None:
            nonlocal ended
            if message["type"] == "http.response.start":
                if not headers.done():
                    headers.set_result((message["status"], message.get("headers", [])))
            elif message["type"] == "http.response.body":
                chunk = message.get("body", b"")
                if chunk:
                    await queue.put(chunk)
                if not message.get("more_body", False):
                    ended = True
                    await queue.put(None)

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": request.method,
            "headers": request.headers.raw,
            "scheme": request.url.scheme,
            "path": request.url.path,
            "raw_path": request.url.raw_path.split(b"?", 1)[0],
            "query_string": request.url.query,
            "server": (request.url.host, request.url.port),
            "client": self.client,
            "root_path": self.root_path,
        }

        async def run() -> None:
            try:
                await self.app(scope, receive, send)
                if not headers.done():
                    raise RuntimeError("The adapter did not start a response")
                if not ended:
                    await queue.put(None)
            except asyncio.CancelledError:
                if not headers.done():
                    headers.cancel()
                raise
            except Exception as error:
                if not headers.done():
                    headers.set_exception(error)
                elif not disconnected.is_set():
                    await queue.put(error)

        task = asyncio.create_task(run(), name="private-a2a-adapter")
        try:
            status, response_headers = await headers
        except BaseException:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        return httpx2.Response(
            status, headers=response_headers, stream=_QueueStream(queue, task, disconnected)
        )
