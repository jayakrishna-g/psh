"""Sync ``SyncServiceLocator`` -- only for startup paths that cannot ``await``.

Most consumers should use the async ``ServiceLocator``. This wrapper exists
for the same reason as ``SyncRegistryClient``: bootstrap before the event
loop is up.
"""

from __future__ import annotations

import os
import time

import httpx2
import structlog

from .errors import ServiceNotFound
from .locator import DEFAULT_TTL_SECONDS

logger = structlog.get_logger(__name__)


class SyncServiceLocator:
    """Blocking variant for startup paths."""

    def __init__(
        self,
        registry_url: str | None = None,
        *,
        cache_ttl_seconds: int = DEFAULT_TTL_SECONDS,
        timeout_seconds: float = 5.0,
    ) -> None:
        self._registry_url = (registry_url or os.environ.get("REGISTRY_URL", "http://localhost:8001")).rstrip("/")
        self._ttl = cache_ttl_seconds
        self._timeout = timeout_seconds
        self._cache: dict[str, str] = {}
        self._cache_loaded_at: float = 0.0

    def _cache_is_fresh(self) -> bool:
        return bool(self._cache) and (time.monotonic() - self._cache_loaded_at) < self._ttl

    def _reload(self) -> None:
        url = f"{self._registry_url}/services"
        try:
            with httpx2.Client(timeout=self._timeout) as client:
                resp = client.get(url)
        except httpx2.HTTPError as exc:
            raise ServiceNotFound(
                name="<all>",
                reason=f"registry GET /services failed: {exc}",
            ) from exc
        if resp.status_code != 200:
            raise ServiceNotFound(
                name="<all>",
                reason=f"registry returned {resp.status_code} on GET /services",
            )
        body = resp.json()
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

    def resolve(self, name: str) -> str:
        if not self._cache_is_fresh():
            self._reload()
        url = self._cache.get(name)
        if url is None:
            raise ServiceNotFound(name)
        return url

    def resolve_optional(self, name: str) -> str | None:
        try:
            return self.resolve(name)
        except ServiceNotFound:
            return None
