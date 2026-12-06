"""SDK clients self-resolve their URLs through the discovery locator."""

from __future__ import annotations

import pytest

from cairnly_sdk.discovery import ServiceLocator, set_default_locator
from cairnly_sdk.marketplace import Marketplacer
from cairnly_sdk.registry import SimpleRegistryClient, SyncRegistryClient


class _StubLocator(ServiceLocator):
    """ServiceLocator that returns a canned URL without any HTTP."""

    def __init__(self, urls: dict[str, str]) -> None:
        super().__init__("http://unused")
        self._stub_urls = urls

    async def resolve(self, name: str) -> str:  # type: ignore[override]
        return self._stub_urls[name]

    async def prefetch(self, names=None):  # type: ignore[override]
        return dict(self._stub_urls)


# ──────────────────────────────────────────────────────────────────────────
# Marketplacer self-resolves
# ──────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_marketplacer_no_url_resolves_via_locator() -> None:
    locator = _StubLocator({"marketplace": "http://resolved-marketplace:8002"})
    client = Marketplacer(locator=locator)
    url = await client._ensure_resolved()
    assert url == "http://resolved-marketplace:8002"
    assert client.marketplace_url == "http://resolved-marketplace:8002"


@pytest.mark.asyncio
async def test_marketplacer_no_url_uses_default_locator(monkeypatch) -> None:
    set_default_locator(_StubLocator({"marketplace": "http://default-mp:8002"}))
    try:
        client = Marketplacer()
        url = await client._ensure_resolved()
        assert url == "http://default-mp:8002"
    finally:
        set_default_locator(None)


@pytest.mark.asyncio
async def test_marketplacer_explicit_url_takes_precedence() -> None:
    locator = _StubLocator({"marketplace": "http://locator:8002"})
    client = Marketplacer("http://override:8002", locator=locator)
    url = await client._ensure_resolved()
    assert url == "http://override:8002"


# ──────────────────────────────────────────────────────────────────────────
# Registry client uses REGISTRY_URL bootstrap (no locator round-trip)
# ──────────────────────────────────────────────────────────────────────────


def test_simple_registry_client_uses_env_when_no_url(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://reg.local:8001")
    client = SimpleRegistryClient()
    assert client.http_client.registry_url == "http://reg.local:8001"


def test_simple_registry_client_explicit_url_overrides_env(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://env.local:8001")
    client = SimpleRegistryClient("http://explicit.local:8001")
    assert client.http_client.registry_url == "http://explicit.local:8001"


def test_sync_registry_client_uses_env_when_no_url(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://reg.local:8001")
    client = SyncRegistryClient()
    assert client.registry_url == "http://reg.local:8001"


def test_sync_registry_client_explicit_url_overrides_env(monkeypatch) -> None:
    monkeypatch.setenv("REGISTRY_URL", "http://env.local:8001")
    client = SyncRegistryClient("http://explicit.local:8001")
    assert client.registry_url == "http://explicit.local:8001"


def test_simple_registry_client_falls_back_to_localhost_default(monkeypatch) -> None:
    monkeypatch.delenv("REGISTRY_URL", raising=False)
    client = SimpleRegistryClient()
    assert client.http_client.registry_url == "http://localhost:8001"
