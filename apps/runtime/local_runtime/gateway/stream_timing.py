"""One timing line per gateway completion response, logged when its body closes.

Joined with llm-proxy's ``LLM stream finished`` on the request id, it tells a
slow first chunk from the provider (proxy ``first_chunk_ms`` is already late)
apart from one held on the way back (proxy → Kong → VPN → here).
"""

from __future__ import annotations

import time
from collections.abc import AsyncIterator, Callable
from typing import cast

import httpx2
import structlog

logger = structlog.get_logger(__name__)

_DATA_LINE = b"\ndata:"


class _TimedStream(httpx2.AsyncByteStream):
    """Stamps body reads; logs ``gateway_stream_timing`` once on close."""

    def __init__(
        self,
        inner: httpx2.AsyncByteStream,
        *,
        request_id: str | None,
        status_code: int,
        sent_at: float,
        headers_at: float,
        clock: Callable[[], float],
    ) -> None:
        self._inner = inner
        self._request_id = request_id
        self._status_code = status_code
        self._sent_at = sent_at
        self._headers_at = headers_at
        self._clock = clock
        self._first_byte_at: float | None = None
        self._first_data_at: float | None = None
        self._last_byte_at: float | None = None
        self._max_gap = 0.0
        self._bytes = 0
        # Heartbeats are ``: heartbeat`` comments, so the first line starting
        # with ``data:`` is the first real chunk. A leading newline catches
        # one at the very start; the tail catches one split across reads.
        self._scan_tail = b"\n"
        self._completed = False
        self._error: str | None = None
        self._logged = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        try:
            async for chunk in self._inner:
                now = self._clock()
                if self._last_byte_at is None:
                    self._first_byte_at = now
                elif now - self._last_byte_at > self._max_gap:
                    self._max_gap = now - self._last_byte_at
                self._last_byte_at = now
                self._bytes += len(chunk)
                if self._first_data_at is None:
                    scanned = self._scan_tail + chunk
                    if _DATA_LINE in scanned:
                        self._first_data_at = now
                    else:
                        self._scan_tail = scanned[-len(_DATA_LINE) :]
                yield chunk
        except Exception as exc:
            self._error = type(exc).__name__
            raise
        self._completed = True

    async def aclose(self) -> None:
        try:
            await self._inner.aclose()
        finally:
            if not self._logged:
                self._logged = True
                self._log()

    def _ms(self, at: float | None) -> int | None:
        return None if at is None else round((at - self._sent_at) * 1000)

    def _log(self) -> None:
        logger.info(
            "gateway_stream_timing",
            request_id=self._request_id,
            status_code=self._status_code,
            # All offsets are from the moment this attempt was handed to the
            # transport, so headers_ms includes the upload.
            headers_ms=self._ms(self._headers_at),
            first_byte_ms=self._ms(self._first_byte_at),
            first_data_ms=self._ms(self._first_data_at),
            last_byte_ms=self._ms(self._last_byte_at),
            bytes=self._bytes,
            max_gap_ms=round(self._max_gap * 1000),
            completed=self._completed,
            error=self._error,
        )


class GatewayStreamTimingTransport(httpx2.AsyncBaseTransport):
    """Times each attempt's POST to the gateway's chat-completions endpoint."""

    def __init__(
        self,
        wrapped: httpx2.AsyncBaseTransport,
        *,
        gateway_url: str,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._wrapped = wrapped
        self._endpoint = httpx2.URL(gateway_url.rstrip("/") + "/llm/v1/chat/completions")
        self._clock = clock

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        if not (
            request.method == "POST"
            and request.url.copy_with(query=None, fragment=None) == self._endpoint
        ):
            return await self._wrapped.handle_async_request(request)
        sent_at = self._clock()
        response = await self._wrapped.handle_async_request(request)
        response.stream = _TimedStream(
            # An async transport's response streams asynchronously.
            cast(httpx2.AsyncByteStream, response.stream),
            request_id=(
                request.headers.get("x-cairnly-request-id") or request.headers.get("x-request-id")
            ),
            status_code=response.status_code,
            sent_at=sent_at,
            headers_at=self._clock(),
            clock=self._clock,
        )
        return response

    async def aclose(self) -> None:
        await self._wrapped.aclose()
