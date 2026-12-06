"""Thin async HTTP proxy to the upstream API gateway.

Owns gateway round-trips (model resolution, composer-preference normalization,
store fetches) plus auth-header injection. Holds no chat or workspace state.
"""

from __future__ import annotations

from typing import Any

import httpx2
import structlog
from local_runtime.auth.facade import AuthFacade
from local_runtime.composer import normalize_composer_preferences
from local_runtime.network.http import make_http_client
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.settings import RuntimeSettings
from cairnly_sdk.discovery import make_url_resolver

logger = structlog.get_logger(__name__)


class GatewayProxyError(Exception):
    """Gateway transport failure normalized before it reaches route handlers."""

    def __init__(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        method: str,
        url: str,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.method = method
        self.url = url

    @classmethod
    def from_httpx(
        cls,
        exc: httpx2.TransportError,
        *,
        method: str,
        url: str,
    ) -> GatewayProxyError:
        if isinstance(exc, httpx2.TimeoutException):
            return cls(
                status_code=504,
                code="gateway_timeout",
                message="Gateway request timed out.",
                method=method,
                url=url,
            )
        return cls(
            status_code=503,
            code="gateway_unreachable",
            message="Could not reach the gateway.",
            method=method,
            url=url,
        )


class GatewayProxy:
    """Thin proxy to the api-gateway.

    The auth header is read off the shared AuthFacade so the gateway
    sees the latest token without any explicit refresh dance.
    """

    def __init__(
        self,
        settings: RuntimeSettings,
        auth: AuthFacade,
    ) -> None:
        self.settings = settings
        self.auth = auth
        # api-gateway URL resolved via the discovery locator on first call;
        # explicit settings.api_gateway_url still wins as override.
        self._resolve_gateway_url = make_url_resolver(
            "api-gateway",
            initial=settings.api_gateway_url,
        )
        # The client is thin: its sockets live in the process transport
        # (network/http.py), which is what the connectivity loop resets when
        # egress goes stale, so this pool is dropped with every other one.
        self._client: httpx2.AsyncClient | None = None

    def _http_client(self) -> httpx2.AsyncClient:
        if self._client is None:
            self._client = make_http_client(timeout=httpx2.Timeout(10.0, read=30.0))
        return self._client

    async def aclose(self) -> None:
        client = self._client
        self._client = None
        if client is not None:
            await client.aclose()

    async def _gateway_headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        access_token = await self.auth.load_access_token()
        if access_token:
            headers["Authorization"] = f"Bearer {access_token}"
        return headers

    async def _request(
        self,
        client: httpx2.AsyncClient,
        *,
        method: str,
        url: str,
        headers: dict[str, str],
        json_body: dict[str, Any] | None,
        timeout_seconds: float | None = None,
    ) -> httpx2.Response:
        try:
            return await client.request(
                method,
                url,
                headers=headers,
                json=json_body,
                timeout=(
                    httpx2.Timeout(timeout_seconds, connect=10)
                    if timeout_seconds is not None
                    else httpx2.USE_CLIENT_DEFAULT
                ),
            )
        except httpx2.TransportError as exc:
            raise GatewayProxyError.from_httpx(
                exc,
                method=method,
                url=url,
            ) from exc

    async def request_json(
        self,
        *,
        method: str,
        path: str,
        gateway_url: str | None = None,
        json_body: dict[str, Any] | None = None,
        timeout_seconds: float | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> Any:
        headers = {**(extra_headers or {}), **await self._gateway_headers()}
        base_url = gateway_url or await self._resolve_gateway_url()
        client = self._http_client()
        url = f"{base_url}{path}"
        response = await self._request(
            client,
            method=method,
            url=url,
            headers=headers,
            json_body=json_body,
            **({"timeout_seconds": timeout_seconds} if timeout_seconds is not None else {}),
        )
        if response.status_code == 401:
            # A downstream feature (for example GitLab through MR Hub) may also
            # return 401. Ask Supabase for the authoritative answer before
            # mutating the Desktop session.
            await self._ensure_session(headers, method=method, url=url)
        response.raise_for_status()
        if not response.content:
            return None
        return response.json()

    async def _ensure_session(self, headers: dict[str, str], *, method: str, url: str) -> None:
        """After a 401: fail with session_expired if Supabase agrees."""
        if headers.get("Authorization") and await self.auth.refresh_authenticated_user(force=True) is None:
            raise GatewayProxyError(
                status_code=401,
                code="session_expired",
                message="Your Cairnly session expired. Sign in again.",
                method=method,
                url=url,
            )

    async def request_bytes(self, *, path: str, max_bytes: int, gateway_url: str | None = None) -> bytes:
        """GET a binary body (e.g. a skill archive), streamed and capped at
        ``max_bytes``. Same auth and 401 handling as ``request_json``; a
        larger body raises ``GatewayProxyError`` code ``response_too_large``."""
        headers = await self._gateway_headers()
        base_url = gateway_url or await self._resolve_gateway_url()
        url = f"{base_url}{path}"
        try:
            async with self._http_client().stream(
                "GET", url, headers=headers, timeout=httpx2.Timeout(10.0, read=60.0)
            ) as response:
                if response.status_code == 401:
                    await self._ensure_session(headers, method="GET", url=url)
                if response.status_code >= 400:
                    await response.aread()
                    response.raise_for_status()
                if response.status_code != 200:
                    raise GatewayProxyError(
                        status_code=502,
                        code="gateway_unexpected_status",
                        message=f"Gateway answered {response.status_code}.",
                        method="GET",
                        url=url,
                    )
                chunks: list[bytes] = []
                received = 0
                async for chunk in response.aiter_bytes():
                    received += len(chunk)
                    if received > max_bytes:
                        raise GatewayProxyError(
                            status_code=502,
                            code="response_too_large",
                            message="Gateway response is larger than expected.",
                            method="GET",
                            url=url,
                        )
                    chunks.append(chunk)
                return b"".join(chunks)
        except httpx2.TransportError as exc:
            raise GatewayProxyError.from_httpx(exc, method="GET", url=url) from exc

    async def resolve_composer_preferences(
        self,
        composer_preferences: ComposerPreferences | dict[str, Any],
        *,
        gateway_url: str | None = None,
    ) -> dict[str, Any]:
        # The gateway's resolver still speaks the legacy
        # {selected_service, llm_id, extra_tool_server_ids} shape. Pin
        # selected_service=None so it falls back to "auto" metadata resolution -
        # the pure-agent runtime has no agent-routing concept.
        normalized = normalize_composer_preferences(composer_preferences)
        legacy_payload = {
            "selected_service": None,
            "llm_id": normalized.llm_id,
            "extra_tool_server_ids": list(normalized.extra_tool_server_ids),
        }
        return await self.request_json(
            method="POST",
            path="/v1/store/composer/resolve",
            gateway_url=gateway_url,
            json_body=legacy_payload,
        )
