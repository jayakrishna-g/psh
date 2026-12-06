import httpx2
import pytest

from cairnly_sdk.marketplace import CatalogReader, ForwardedResponse, Marketplacer
from cairnly_sdk.registry import RegistryClient, SimpleRegistryClient, SyncRegistryClient


def test_registry_client_exports() -> None:
    assert RegistryClient is SimpleRegistryClient

    client = SimpleRegistryClient("http://registry.local")

    assert client.http_client.registry_url == "http://registry.local"
    assert SyncRegistryClient("http://registry.local").registry_url == "http://registry.local"


def test_marketplace_client_exports() -> None:
    client = Marketplacer("http://marketplace.local")

    assert client.marketplace_url == "http://marketplace.local"
    assert ForwardedResponse(status_code=204, content=b"").status_code == 204
    assert CatalogReader is not None


@pytest.mark.asyncio
async def test_registry_client_uses_mesh_headers_provider() -> None:
    async def registry_headers() -> dict[str, str]:
        return {"X-Cairnly-Mesh-Service": "api-gateway"}

    client = SimpleRegistryClient(
        "http://registry.local",
        headers_provider=registry_headers,
    )

    assert await client.http_client._headers() == {"X-Cairnly-Mesh-Service": "api-gateway"}


def test_sync_registry_client_has_no_auth_surface() -> None:
    client = SyncRegistryClient("http://registry.local")
    assert not hasattr(client, "auth_token")
    assert not hasattr(client, "auth_provider")


@pytest.mark.asyncio
async def test_marketplace_uses_mesh_headers_provider() -> None:
    async def marketplace_headers() -> dict[str, str]:
        return {"X-Cairnly-Mesh-Service": "api-gateway"}

    client = Marketplacer("http://marketplace.local", headers_provider=marketplace_headers)

    assert await client._headers() == {"X-Cairnly-Mesh-Service": "api-gateway"}
    assert await client._headers(headers={"X-Cairnly-Mesh-User-Id": "u_1"}) == {
        "X-Cairnly-Mesh-User-Id": "u_1",
    }


@pytest.mark.asyncio
async def test_marketplace_lists_store_runtime_servers_via_internal_endpoint() -> None:
    seen: list[tuple[str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.url.path, dict(request.url.params)))
        return httpx2.Response(200, json=[{"server_id": "mr-hub"}])

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.list_store_runtime_servers(
        user_email="owner@example.com",
    ) == [{"server_id": "mr-hub"}]
    assert seen == [
        (
            "/internal/catalog/runtime/mcp-servers",
            {"user_email": "owner@example.com"},
        )
    ]
    await client.close()


@pytest.mark.asyncio
async def test_marketplace_health_uses_ready_and_normalizes_shape() -> None:
    def handler(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/ready"
        return httpx2.Response(
            200,
            json={
                "status": "ok",
                "checks": {
                    "redis_alive": {"ok": True},
                    "mongo_alive": {"ok": True},
                },
            },
        )

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.health_check() == {
        "status": "healthy",
        "redis_healthy": True,
        "mongo_healthy": True,
    }
    await client.close()


@pytest.mark.asyncio
async def test_marketplace_health_preserves_failing_ready_checks() -> None:
    def handler(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/ready"
        return httpx2.Response(
            503,
            json={
                "status": "unavailable",
                "checks": {
                    "redis_alive": {"ok": False},
                    "mongo_alive": {"ok": True},
                },
            },
        )

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.health_check() == {
        "status": "unhealthy",
        "redis_healthy": False,
        "mongo_healthy": True,
    }
    await client.close()


@pytest.mark.asyncio
async def test_marketplace_health_falls_back_to_legacy_health_on_ready_404() -> None:
    seen_paths: list[str] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen_paths.append(request.url.path)
        if request.url.path == "/ready":
            return httpx2.Response(404, json={"detail": "not found"})
        return httpx2.Response(
            200,
            json={
                "status": "healthy",
                "redis_healthy": True,
                "mongo_healthy": True,
                "manifest_generation": 12,
            },
        )

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.health_check() == {
        "status": "healthy",
        "redis_healthy": True,
        "mongo_healthy": True,
    }
    assert seen_paths == ["/ready", "/health"]
    await client.close()
