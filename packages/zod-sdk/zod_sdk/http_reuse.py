"""Keep pooled connections across OpenAI-style streamed completions.

The OpenAI SDK stops reading a chat-completion stream at ``data: [DONE]`` and
closes the response at once. The bytes that end the HTTP response (the last
chunk of a chunked body) are still unread, so HTTPX cannot hand the connection
back to its pool and closes it: every streamed completion then pays a new
TCP + TLS handshake, and is exposed to any handshake stall on the path.

:func:`drain_on_close` wraps a transport so that, when an event-stream reader
closes right after ``[DONE]``, the few remaining bytes are read before closing.
Anything else (an early close, a Stop, a non-SSE response) closes as before.
Works with ``httpx`` and ``httpx2``, which share this API.
"""

from __future__ import annotations

import asyncio
from functools import cache
from types import ModuleType
from typing import Any

SSE_DONE = b"data: [DONE]"
DRAIN_MAX_BYTES = 64 * 1024
DRAIN_TIMEOUT_SECONDS = 0.5


def drain_on_close(transport: Any, httpx_module: ModuleType) -> Any:
    """Wrap ``transport`` (an ``httpx_module.AsyncBaseTransport``)."""
    return _transport_class(httpx_module)(transport)


@cache
def _transport_class(httpx_module: ModuleType) -> type:
    class DrainingStream(httpx_module.AsyncByteStream):
        def __init__(self, inner: Any) -> None:
            self._inner = inner
            self._iterator: Any = None
            self._tail = b""
            self._finished = False

        async def __aiter__(self):
            self._iterator = self._inner.__aiter__()
            async for chunk in self._iterator:
                self._tail = (self._tail + chunk)[-64:]
                yield chunk
            self._finished = True

        def _ended_with_done(self) -> bool:
            return self._tail.rstrip().endswith(SSE_DONE)

        async def _drain(self) -> None:
            read = 0
            async for chunk in self._iterator:
                read += len(chunk)
                if read > DRAIN_MAX_BYTES:
                    return

        async def aclose(self) -> None:
            try:
                if self._iterator is not None and not self._finished and self._ended_with_done():
                    try:
                        await asyncio.wait_for(self._drain(), DRAIN_TIMEOUT_SECONDS)
                    except (TimeoutError, httpx_module.HTTPError, OSError):
                        pass
            finally:
                await self._inner.aclose()

    class DrainOnCloseTransport(httpx_module.AsyncBaseTransport):
        def __init__(self, wrapped: Any) -> None:
            self.wrapped = wrapped

        async def handle_async_request(self, request: Any) -> Any:
            response = await self.wrapped.handle_async_request(request)
            content_type = response.headers.get("content-type", "")
            if content_type.split(";", 1)[0].strip().lower() == "text/event-stream":
                response.stream = DrainingStream(response.stream)
            return response

        async def aclose(self) -> None:
            await self.wrapped.aclose()

    return DrainOnCloseTransport
