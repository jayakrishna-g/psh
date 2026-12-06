"""Async ``ServiceLocator`` -- resolves infra-service URLs from the registry."""

from __future__ import annotations

import asyncio
import os
import time
from collections.abc import Callable, Iterable

import aiohttp
import httpx2
import structlog

from .errors import ServiceNotFound

logger = structlog.get_logger(__name__)

DEFAULT_TTL_SECONDS = 300


class ServiceLocator:
    """Async locator. Caches the full /services map for ``cache_ttl_seconds``.

    SDK clients self-resolve through this -- they must NOT hit the registry on
    every outgoing request.  Resolve once at startup, cache for pod lifetime.
    """

    def __init__(
        self,
        registry_url: str,
        *,
        cache_ttl_seconds: int = DEFAULT_TTL_SECONDS,
        request_timeout_seconds: float = 5.0,
        http_client_factory: Callable[..., httpx2.AsyncClient] | None = None,
    ) -> None:
        self._registry_url = registry_url.rstrip("/")
        self._ttl = cache_ttl_seconds
        self._timeout = request_timeout_seconds
        self._http_client_factory = http_client_factory
        self._cache: dict[str, str] = {}
        self._cache_loaded_at: float = 0.0
        self._lock = asyncio.Lock()
        self._session: aiohttp.ClientSession | None = None

    @property
    def registry_url(self) -> str:
        return self._registry_url

    async def _get_session(self) -> aiohttp.ClientSession:
        if self._session is None:
            self._session = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=self._timeout)
            )
        return self._session

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def __aenter__(self) -> ServiceLocator:
        return self

    async def __aexit__(self, *_args: object) -> None:
        await self.close()

    def _cache_is_fresh(self) -> bool:
        return bool(self._cache) and (time.monotonic() - self._cache_loaded_at) < self._ttl

    async def prefetch(
        self,
        names: Iterable[str] | None = None,
    ) -> dict[str, str]:
        """Fetch the full /services map once and cache it.

        Returns the requested subset (or the full map if ``names`` is None).
        Use this in a service's lifespan startup to amortize the registry
        round-trip across all later resolutions.
        """
        await self._reload()
        if names is None:
            return dict(self._cache)
        return {name: self._cache[name] for name in names if name in self._cache}

    async def _reload(self) -> None:
        async with self._lock:
            if self._cache_is_fresh():
                return
            url = f"{self._registry_url}/services"
            try:
                if self._http_client_factory is not None:
                    async with self._http_client_factory(timeout=self._timeout) as client:
                        response = await client.get(url)
                        status = response.status_code
                        body = response.json() if status == 200 else None
                else:
                    session = await self._get_session()
                    async with session.get(url) as resp:
                        status = resp.status
                        body = await resp.json() if status == 200 else None
                if status != 200:
                    raise ServiceNotFound(
                        name="<all>", reason=f"registry returned {status} on GET /services",
                    )
            except (aiohttp.ClientError, httpx2.HTTPError) as exc:
                raise ServiceNotFound(
                    name="<all>",
                    reason=f"registry GET /services failed: {exc}",
                ) from exc

            if not isinstance(body, dict):
                raise ServiceNotFound(
                    name="<all>",
                    reason=f"registry returned {type(body).__name__}, expected dict",
                )

            new_cache: dict[str, str] = {}
            for name, entry in body.items():
                if isinstance(entry, dict) and isinstance(entry.get("url"), str):
                    new_cache[name] = entry["url"]
            self._cache = new_cache
            self._cache_loaded_at = time.monotonic()
            logger.info(
                "service-locator cache refreshed",
                registry_url=self._registry_url,
                count=len(new_cache),
            )

    async def resolve(self, name: str) -> str:
        """Return the URL for ``name``. Raises ``ServiceNotFound`` if missing."""
        if not self._cache_is_fresh():
            await self._reload()
        url = self._cache.get(name)
        if url is None:
            raise ServiceNotFound(name)
        return url

    async def resolve_optional(self, name: str) -> str | None:
        """Same as ``resolve()`` but returns None on miss instead of raising."""
        try:
            return await self.resolve(name)
        except ServiceNotFound:
            return None

    def cached_url(self, name: str) -> str | None:
        """Synchronous read of an already-cached URL. Returns None if not cached
        or cache is stale."""
        if not self._cache_is_fresh():
            return None
        return self._cache.get(name)


# ──────────────────────────────────────────────────────────────────────────
# Process-wide default singleton
# ──────────────────────────────────────────────────────────────────────────

_DEFAULT: ServiceLocator | None = None
_DEFAULT_LOCK = asyncio.Lock()


def _resolve_registry_bootstrap_url() -> str:
    """Return the bootstrap REGISTRY_URL (env-var only).

    This is the one URL that *must* come from the environment -- you can't
    discover the registry's URL from the registry itself.
    """
    url = os.environ.get("REGISTRY_URL")
    if url:
        return url
    # Last-resort default: localhost. Useful for local dev / tests.
    return "http://localhost:8001"


def get_default_locator() -> ServiceLocator:
    """Return the process-wide default ``ServiceLocator`` (singleton).

    Built lazily from ``REGISTRY_URL`` env var. Used by SDK clients when no
    URL or locator is supplied at construction time.
    """
    global _DEFAULT
    if _DEFAULT is None:
        _DEFAULT = ServiceLocator(_resolve_registry_bootstrap_url())
    return _DEFAULT


def set_default_locator(locator: ServiceLocator | None) -> None:
    """Override (or clear) the default locator. Test hook."""
    global _DEFAULT
    _DEFAULT = locator
