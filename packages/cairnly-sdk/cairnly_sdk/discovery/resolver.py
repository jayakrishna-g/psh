"""Per-call-site URL resolver helpers.

Bespoke HTTP clients (scheduler, MCP servers, ...) that aren't part
of the SDK still need to learn which URL to call. Rather than each one
re-implementing the locator dance, they take a small async resolver that
caches after the first call.

Usage::

    from cairnly_sdk.discovery import make_url_resolver

    class MarketplaceClient:
        def __init__(self, base_url: str | None = None) -> None:
            self._resolve_url = make_url_resolver("marketplace", initial=base_url)

        async def request(self, ...):
            url = await self._resolve_url()
            ...
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from .locator import ServiceLocator, get_default_locator

UrlResolver = Callable[[], Awaitable[str]]


def make_url_resolver(
    service_name: str,
    *,
    initial: str | None = None,
    locator: ServiceLocator | None = None,
) -> UrlResolver:
    """Return an async callable that yields the URL for ``service_name``.

    - If ``initial`` is supplied (a literal URL), it's returned every time --
      useful for tests and for explicit overrides.
    - Otherwise the supplied (or default-singleton) ``ServiceLocator`` is
      used to resolve once and cache.
    """
    cached: dict[str, str] = {}
    if initial:
        cached["url"] = initial.rstrip("/")

    async def _resolve() -> str:
        if "url" not in cached:
            loc = locator or get_default_locator()
            url = await loc.resolve(service_name)
            cached["url"] = url.rstrip("/")
        return cached["url"]

    return _resolve
