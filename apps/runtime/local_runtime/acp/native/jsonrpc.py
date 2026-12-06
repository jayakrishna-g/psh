"""JSON-RPC 2.0 with an agent process over stdio, one JSON object per line.

Native agent protocols (Codex's app-server, say) are JSON-RPC both ways: the
client sends requests and notifications, and the agent sends notifications
and requests of its own (an approval, a tool call) that the client answers.
:class:`JsonRpcConnection` owns the process (through
:class:`~local_runtime.acp.process.AcpProcess`, so it is stopped as a tree
with the runtime), pairs responses with requests, delivers the agent's
notifications in order, and serves its requests concurrently: a question
waiting on the user must not hold up the stream.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import Awaitable, Callable
from typing import Any

import structlog
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.process import AcpProcess

logger = structlog.get_logger(__name__)

RequestHandler = Callable[[str, dict[str, Any]], Awaitable[Any]]
NotificationHandler = Callable[[str, dict[str, Any]], Awaitable[None]]

METHOD_NOT_FOUND = -32601
INTERNAL_ERROR = -32603
# Lines can be long (a command's whole output); read in chunks, not readline().
_READ_CHUNK = 1 << 16


class JsonRpcError(Exception):
    """An error response, or one to send back for the agent's request."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data

    def payload(self) -> dict[str, Any]:
        error: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.data is not None:
            error["data"] = self.data
        return error


async def _unhandled_request(method: str, params: dict[str, Any]) -> Any:
    raise JsonRpcError(METHOD_NOT_FOUND, f"Cairnly does not handle {method}")


async def _ignored_notification(method: str, params: dict[str, Any]) -> None:
    return None


class JsonRpcConnection:
    def __init__(
        self,
        config: AcpHarnessConfig,
        *,
        on_request: RequestHandler = _unhandled_request,
        on_notification: NotificationHandler = _ignored_notification,
    ) -> None:
        self._process = AcpProcess(config)
        self._on_request = on_request
        self._on_notification = on_notification
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._next_id = 0
        self._write_lock = asyncio.Lock()
        self._reader: asyncio.Task[None] | None = None
        self._served: set[asyncio.Task[None]] = set()
        self._closed = False

    @property
    def alive(self) -> bool:
        return not self._closed and self._process.alive

    async def start(self) -> None:
        await self._process.start()
        self._reader = asyncio.create_task(self._read(), name="jsonrpc-reader")

    async def request(self, method: str, params: Any = None) -> Any:
        if not self.alive:
            raise ConnectionError("The agent process is not running")
        self._next_id += 1
        request_id = self._next_id
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            await self._send(
                {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
            )
            return await future
        finally:
            self._pending.pop(request_id, None)

    async def notify(self, method: str, params: Any = None) -> None:
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        await self._send(message)

    async def _send(self, message: dict[str, Any]) -> None:
        process = self._process.process
        if process is None or process.stdin is None:
            raise ConnectionError("The agent process is not running")
        line = json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n"
        async with self._write_lock:
            process.stdin.write(line.encode("utf-8"))
            await process.stdin.drain()

    async def _read(self) -> None:
        process = self._process.process
        assert process is not None and process.stdout is not None
        buffer = b""
        try:
            while chunk := await process.stdout.read(_READ_CHUNK):
                buffer += chunk
                *lines, buffer = buffer.split(b"\n")
                for line in lines:
                    if line.strip():
                        await self._dispatch(line)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("jsonrpc_reader_failed", error=describe_exception(error))
        finally:
            self._closed = True
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("The agent process exited"))

    async def _dispatch(self, line: bytes) -> None:
        try:
            message = json.loads(line)
        except ValueError:
            logger.warning("jsonrpc_invalid_line", size=len(line))
            return
        if not isinstance(message, dict):
            return
        method = message.get("method")
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        if method is None:
            future = self._pending.get(message.get("id"))  # type: ignore[arg-type]
            if future is None or future.done():
                return
            if "error" in message:
                error = message["error"] or {}
                future.set_exception(
                    JsonRpcError(
                        int(error.get("code", INTERNAL_ERROR)),
                        str(error.get("message", "Agent error")),
                        error.get("data"),
                    )
                )
            else:
                future.set_result(message.get("result"))
        elif "id" in message:
            task = asyncio.create_task(self._serve(message["id"], method, params))
            self._served.add(task)
            task.add_done_callback(self._served.discard)
        else:
            try:
                await self._on_notification(method, params)
            except Exception as error:
                logger.warning(
                    "jsonrpc_notification_failed", method=method, error=describe_exception(error)
                )

    async def _serve(self, request_id: Any, method: str, params: dict[str, Any]) -> None:
        try:
            result = await self._on_request(method, params)
            response: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id, "result": result}
        except JsonRpcError as error:
            response = {"jsonrpc": "2.0", "id": request_id, "error": error.payload()}
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("jsonrpc_request_failed", method=method, error=describe_exception(error))
            response = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": INTERNAL_ERROR, "message": describe_exception(error)},
            }
        with contextlib.suppress(ConnectionError, OSError):
            await self._send(response)

    async def close(self) -> None:
        self._closed = True
        for task in list(self._served):
            task.cancel()
        await asyncio.gather(*self._served, return_exceptions=True)
        await self._process.close()
        if self._reader is not None:
            self._reader.cancel()
            await asyncio.gather(self._reader, return_exceptions=True)
