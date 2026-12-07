"""High-level async SDK facade.

`SimpleRegistryClient` is the primary entry point for registry-owned
discovery and runtime status APIs.

Retries on transient errors via tenacity. For sync startup paths that
can't `await`, use `SyncRegistryClient` in `client/sync.py`.
"""

from __future__ import annotations

from typing import Any

import structlog

from ._http import AsyncHeadersProvider
from .core import RegistryHTTPClient

logger = structlog.get_logger(__name__)


class SimpleRegistryClient:
    """User-facing async registry SDK."""

    def __init__(
        self,
        registry_url: str | None = None,
        *,
        headers_provider: AsyncHeadersProvider | None = None,
    ) -> None:
        self.http_client = RegistryHTTPClient(
            registry_url,
            headers_provider=headers_provider,
        )
        self.logger = logger.bind(component="simple_registry_client")

    # ── Downdetector ops ─────────────────────────────────────────────

    async def discover(
        self,
        service_name: str,
    ) -> dict[str, Any] | None:
        return await self.http_client.discover_service(service_name)

    async def list_services(
        self,
        include_inactive: bool = False,
    ) -> list[dict[str, Any]]:
        return await self.http_client.list_services(include_inactive)

    async def get_server_status(
        self,
        server_id: str,
    ) -> dict[str, Any]:
        return await self.http_client.get_server_status(server_id)

    async def get_available_services(
        self,
    ) -> list[str]:
        """Return active service names (routing input for gateways)."""
        services = await self.list_services(include_inactive=False)
        return [svc["name"] for svc in services if svc.get("status") == "active"]

    async def get_all_capabilities_for_llm(self) -> dict[str, dict[str, Any]]:
        """Flattened capability records for routing decisions."""
        try:
            services = await self.list_services(include_inactive=False)
            capabilities: dict[str, dict[str, Any]] = {}
            for agent in services:
                if agent.get("status") != "active":
                    continue
                service_name = agent["name"]
                cap: dict[str, Any] = agent.get("capability", {})
                capabilities[service_name] = {
                    "name": agent["name"],
                    "service_type": agent.get("service_type", "unknown"),
                    "service_category": agent.get("service_category", "agent"),
                    "endpoint_url": agent.get("endpoint_url"),
                    **cap,
                }
            return capabilities
        except Exception as e:
            self.logger.error("Error getting capabilities for LLM", error=str(e))
            return {}

    # ── Registry health + lifecycle ──────────────────────────────────

    async def health(self) -> dict[str, Any]:
        return await self.http_client.health_check()

    async def close(self) -> None:
        await self.http_client.close()

    async def __aenter__(self):
        await self.http_client.__aenter__()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        await self.http_client.__aexit__(exc_type, exc_val, exc_tb)
