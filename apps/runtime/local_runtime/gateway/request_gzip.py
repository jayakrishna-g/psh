"""Lossless compression and bounded upload deadlines for the configured Cairnly gateway."""

from __future__ import annotations

import asyncio
import gzip
import time

import httpx2
from cairnly_sdk.compression import GZIP_CAPABILITY_HEADER

# Give slow links a finite budget based on the bytes actually transmitted.
GATEWAY_UPLOAD_BASE_SECONDS = 30.0
GATEWAY_UPLOAD_FLOOR_BYTES_PER_SECOND = 16 * 1024
GATEWAY_UPLOAD_MAX_SECONDS = 300.0


class GatewayGzipPolicy:
    """Fresh support from catalog or completion responses; no renderer dependency.

    ``enabled`` is the user's switch (Settings > Advanced). Turning it off sends
    plain JSON at once while learned support is kept, so turning it back on
    applies to the next request.
    """

    def __init__(self, *, enabled: bool = True) -> None:
        self.enabled = enabled
        self._limits: tuple[int, int] | None = None
        self._expires_at = 0.0

    def update(self, payload: object, *, ttl_seconds: float) -> None:
        self._limits = None
        self._expires_at = 0.0
        capabilities = payload.get("cairnly_capabilities") if isinstance(payload, dict) else None
        capability = capabilities.get("request_gzip") if isinstance(capabilities, dict) else None
        if not isinstance(capability, dict):
            return
        encoded = capability.get("max_encoded_bytes")
        decoded = capability.get("max_decoded_bytes")
        if type(encoded) is not int or type(decoded) is not int or min(encoded, decoded) <= 0:
            return
        self._limits = (min(encoded, 8 * 1024 * 1024), min(decoded, 16 * 1024 * 1024))
        self._expires_at = time.monotonic() + min(ttl_seconds, 300)

    def update_from_header(self, value: str | None) -> None:
        self.update(None, ttl_seconds=0)
        if not value or value.strip().lower() == "disabled":
            return
        limits: dict[str, int] = {}
        try:
            for field in value.split(";"):
                key, separator, amount = field.strip().partition("=")
                key = key.strip()
                if (
                    not separator
                    or key not in {"max_encoded_bytes", "max_decoded_bytes"}
                    or key in limits
                ):
                    return
                limits[key] = int(amount.strip())
        except ValueError:
            return
        self.update({"cairnly_capabilities": {"request_gzip": limits}}, ttl_seconds=300)

    def limits(self) -> tuple[int, int] | None:
        if not self.enabled or time.monotonic() >= self._expires_at:
            return None
        return self._limits


class GatewayGzipTransport(httpx2.AsyncBaseTransport):
    """Prepare once outside retries, then observe the same gateway's response."""

    def __init__(
        self, wrapped: httpx2.AsyncBaseTransport, *, gateway_url: str, policy: GatewayGzipPolicy
    ) -> None:
        self._wrapped = wrapped
        self._endpoint = httpx2.URL(gateway_url.rstrip("/") + "/llm/v1/chat/completions")
        self._policy = policy

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        matching = (
            request.method == "POST"
            and request.url.copy_with(query=None, fragment=None) == self._endpoint
        )
        if (
            matching
            and request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            == "application/json"
        ):
            try:
                body: bytes | None = request.content
            except httpx2.RequestNotRead:
                # Never consume arbitrary streaming bodies to discover their size.
                body = None
            if body is not None:
                headers = request.headers.copy()
                limits = self._policy.limits()
                if (
                    limits
                    and "content-encoding" not in headers
                    and 64 * 1024 <= len(body) <= limits[1]
                ):
                    encoded = await asyncio.to_thread(gzip.compress, body, compresslevel=1, mtime=0)
                    if (
                        self._policy.limits() == limits
                        and len(encoded) <= limits[0]
                        and len(encoded) * 10 <= len(body) * 9
                    ):
                        body = encoded
                        headers.pop("content-length", None)
                        headers.pop("transfer-encoding", None)
                        headers["content-encoding"] = "gzip"
                extensions = request.extensions.copy()
                timeout = dict(extensions.get("timeout", {}))
                timeout["write"] = min(
                    GATEWAY_UPLOAD_MAX_SECONDS,
                    GATEWAY_UPLOAD_BASE_SECONDS + len(body) / GATEWAY_UPLOAD_FLOOR_BYTES_PER_SECOND,
                )
                extensions["timeout"] = timeout
                request = httpx2.Request(
                    request.method,
                    request.url,
                    headers=headers,
                    content=body,
                    extensions=extensions,
                )
        try:
            response = await self._wrapped.handle_async_request(request)
        except httpx2.HTTPStatusError as error:
            if matching:
                self._policy.update_from_header(error.response.headers.get(GZIP_CAPABILITY_HEADER))
            raise
        if matching:
            self._policy.update_from_header(response.headers.get(GZIP_CAPABILITY_HEADER))
        return response

    async def aclose(self) -> None:
        await self._wrapped.aclose()
