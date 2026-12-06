"""Shared HTTP plumbing for the async registry SDK."""

from __future__ import annotations

import os
from collections.abc import Awaitable, Callable

import aiohttp
import structlog

logger = structlog.get_logger(__name__)

AsyncHeadersProvider = Callable[[], Awaitable[dict[str, str]]]

# Registry is the bootstrap entry point in the service-discovery design --
# the registry SDK cannot resolve its own URL through the locator (that
# would be circular), so it reads REGISTRY_URL from the environment.
_REGISTRY_BOOTSTRAP_DEFAULT = "http://localhost:8001"


def _bootstrap_registry_url() -> str:
    return os.environ.get("REGISTRY_URL", _REGISTRY_BOOTSTRAP_DEFAULT)


class HttpSessionMixin:
    """Shared aiohttp session management for SDK clients.

    Used by `RegistryHTTPClient`. Stores the base URL; lazily
    creates a session; supports async context-manager usage.

    The canonical pattern is no-arg construction -- the registry URL falls
    back to ``REGISTRY_URL`` env var (bootstrap; cannot self-resolve through
    the locator).  Passing ``registry_url=`` is still supported for tests.
    """

    registry_url: str
    headers_provider: AsyncHeadersProvider | None
    session: aiohttp.ClientSession | None

    def __init__(
        self,
        registry_url: str | None = None,
        headers_provider: AsyncHeadersProvider | None = None,
    ) -> None:
        self.registry_url = (registry_url or _bootstrap_registry_url()).rstrip("/")
        self.headers_provider = headers_provider
        self.session = None
        self.logger = logger.bind(component=type(self).__name__)

    async def _get_session(self) -> aiohttp.ClientSession:
        if not self.session:
            self.session = aiohttp.ClientSession()
        return self.session

    async def _headers(self) -> dict[str, str]:
        if self.headers_provider:
            return await self.headers_provider()
        return {}

    async def __aenter__(self):
        self.session = aiohttp.ClientSession()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        if self.session:
            await self.session.close()
            self.session = None

    async def close(self) -> None:
        if self.session:
            await self.session.close()
            self.session = None
