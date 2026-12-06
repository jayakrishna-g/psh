"""Tests for ``cairnly_sdk.discovery.make_url_resolver``."""

from __future__ import annotations

import pytest

from cairnly_sdk.discovery import (
    ServiceLocator,
    make_url_resolver,
    set_default_locator,
)


class _StubLocator(ServiceLocator):
    """ServiceLocator that returns canned URLs without HTTP."""

    def __init__(self, urls: dict[str, str]) -> None:
        super().__init__("http://unused")
        self._stub_urls = urls
        self.calls = 0

    async def resolve(self, name: str) -> str:  # type: ignore[override]
        self.calls += 1
        return self._stub_urls[name]


@pytest.mark.asyncio
async def test_resolver_uses_initial_when_provided() -> None:
    locator = _StubLocator({"marketplace": "http://from-locator:8002"})
    resolve = make_url_resolver("marketplace", initial="http://explicit:8002", locator=locator)
    assert await resolve() == "http://explicit:8002"
    # locator never consulted
    assert locator.calls == 0


@pytest.mark.asyncio
async def test_resolver_strips_trailing_slash() -> None:
    resolve = make_url_resolver("marketplace", initial="http://explicit:8002/")
    assert await resolve() == "http://explicit:8002"


@pytest.mark.asyncio
async def test_resolver_calls_locator_once_then_caches() -> None:
    locator = _StubLocator({"marketplace": "http://resolved:8002"})
    resolve = make_url_resolver("marketplace", locator=locator)
    a = await resolve()
    b = await resolve()
    c = await resolve()
    assert a == b == c == "http://resolved:8002"
    assert locator.calls == 1


@pytest.mark.asyncio
async def test_resolver_falls_back_to_default_locator() -> None:
    locator = _StubLocator({"marketplace": "http://default-mp:8002"})
    set_default_locator(locator)
    try:
        resolve = make_url_resolver("marketplace")
        assert await resolve() == "http://default-mp:8002"
    finally:
        set_default_locator(None)
