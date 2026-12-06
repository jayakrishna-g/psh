"""Tests for ``cairnly_sdk.discovery.ServiceLocator``."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any

import pytest

from cairnly_sdk.discovery import (
    ServiceLocator,
    ServiceNotFound,
    SyncServiceLocator,
    get_default_locator,
    set_default_locator,
)

# ──────────────────────────────────────────────────────────────────────────
# Stub aiohttp session: mimics what the locator calls (session.get(url))
# ──────────────────────────────────────────────────────────────────────────


class _StubResponse:
    def __init__(self, *, status: int, json_body: Any) -> None:
        self.status = status
        self._json = json_body

    async def json(self) -> Any:
        return self._json


class _StubSession:
    def __init__(self, *, response: _StubResponse) -> None:
        self._response = response
        self.calls = 0
        self.closed = False

    def get(self, url: str):  # mirrors aiohttp's signature for `async with`
        self.calls += 1
        self._last_url = url

        @asynccontextmanager
        async def _cm():
            yield self._response

        return _cm()

    async def close(self) -> None:
        self.closed = True


@pytest.fixture
def stub_payload() -> dict[str, dict[str, Any]]:
    return {
        "api-gateway": {
            "name": "api-gateway",
            "url": "http://gateway.local:8000",
            "protocol": "http",
            "metadata": {},
        },
        "marketplace": {
            "name": "marketplace",
            "url": "http://marketplace.local:8002",
            "protocol": "http",
            "metadata": {},
        },
    }


@pytest.fixture
def stub_locator(stub_payload, monkeypatch):
    """ServiceLocator wired to a stub session that records calls."""
    locator = ServiceLocator("http://reg.test:8001")
    session = _StubSession(response=_StubResponse(status=200, json_body=stub_payload))

    async def _get_session() -> _StubSession:  # type: ignore[override]
        return session

    monkeypatch.setattr(locator, "_get_session", _get_session)
    return locator, session


# ──────────────────────────────────────────────────────────────────────────
# prefetch + caching
# ──────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_prefetch_returns_full_map(stub_locator) -> None:
    locator, _ = stub_locator
    full = await locator.prefetch()
    assert set(full.keys()) == {"api-gateway", "marketplace"}
    assert full["marketplace"] == "http://marketplace.local:8002"


@pytest.mark.asyncio
async def test_prefetch_subset_filters(stub_locator) -> None:
    locator, _ = stub_locator
    subset = await locator.prefetch(["api-gateway"])
    assert subset == {"api-gateway": "http://gateway.local:8000"}


@pytest.mark.asyncio
async def test_prefetch_then_resolve_serves_from_cache(stub_locator) -> None:
    locator, session = stub_locator
    await locator.prefetch()
    url = await locator.resolve("marketplace")
    assert url == "http://marketplace.local:8002"
    # exactly one HTTP round-trip
    assert session.calls == 1


@pytest.mark.asyncio
async def test_resolve_without_prefetch_loads_lazily(stub_locator) -> None:
    locator, session = stub_locator
    url = await locator.resolve("api-gateway")
    assert url == "http://gateway.local:8000"
    assert session.calls == 1


@pytest.mark.asyncio
async def test_resolve_optional_returns_none_for_missing(stub_locator) -> None:
    locator, _ = stub_locator
    assert await locator.resolve_optional("does-not-exist") is None


@pytest.mark.asyncio
async def test_resolve_raises_for_missing(stub_locator) -> None:
    locator, _ = stub_locator
    with pytest.raises(ServiceNotFound) as exc_info:
        await locator.resolve("does-not-exist")
    assert "does-not-exist" in str(exc_info.value)


@pytest.mark.asyncio
async def test_ttl_expiry_triggers_reload(stub_payload, monkeypatch) -> None:
    locator = ServiceLocator("http://reg.test:8001", cache_ttl_seconds=0)
    session = _StubSession(response=_StubResponse(status=200, json_body=stub_payload))

    async def _get_session() -> _StubSession:
        return session

    monkeypatch.setattr(locator, "_get_session", _get_session)
    await locator.resolve("marketplace")
    await locator.resolve("marketplace")
    assert session.calls >= 2  # cache expired between calls


# ──────────────────────────────────────────────────────────────────────────
# Failure paths
# ──────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_registry_500_raises(monkeypatch) -> None:
    locator = ServiceLocator("http://reg.test:8001")
    session = _StubSession(response=_StubResponse(status=500, json_body=None))

    async def _get_session() -> _StubSession:
        return session

    monkeypatch.setattr(locator, "_get_session", _get_session)
    with pytest.raises(ServiceNotFound) as exc_info:
        await locator.resolve("anything")
    assert "500" in str(exc_info.value)


@pytest.mark.asyncio
async def test_registry_returns_non_dict_raises(monkeypatch) -> None:
    locator = ServiceLocator("http://reg.test:8001")
    session = _StubSession(response=_StubResponse(status=200, json_body=["nope"]))

    async def _get_session() -> _StubSession:
        return session

    monkeypatch.setattr(locator, "_get_session", _get_session)
    with pytest.raises(ServiceNotFound):
        await locator.resolve("anything")


@pytest.mark.asyncio
async def test_registry_unreachable_raises() -> None:
    async with ServiceLocator("http://127.0.0.1:1") as locator:  # nothing listening
        with pytest.raises(ServiceNotFound):
            await locator.resolve("api-gateway")


# ──────────────────────────────────────────────────────────────────────────
# Default singleton
# ──────────────────────────────────────────────────────────────────────────


def test_get_default_locator_returns_singleton(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://localhost:8001")
    set_default_locator(None)
    a = get_default_locator()
    b = get_default_locator()
    assert a is b
    set_default_locator(None)


def test_set_default_locator_overrides() -> None:
    custom = ServiceLocator("http://custom.local:9000")
    set_default_locator(custom)
    assert get_default_locator() is custom
    set_default_locator(None)


# ──────────────────────────────────────────────────────────────────────────
# SyncServiceLocator
# ──────────────────────────────────────────────────────────────────────────


def test_sync_locator_unreachable_raises() -> None:
    sync = SyncServiceLocator("http://127.0.0.1:1", timeout_seconds=0.5)
    with pytest.raises(ServiceNotFound):
        sync.resolve("api-gateway")


def test_sync_locator_picks_up_env(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://reg-from-env:8001")
    sync = SyncServiceLocator()
    assert sync._registry_url == "http://reg-from-env:8001"
