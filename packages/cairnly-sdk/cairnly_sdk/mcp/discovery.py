"""Registry-backed endpoint discovery helpers for MCP/REST services.

Thin wrappers over the registry SDK. The sync variant is used by SDK
startup paths that can't `await`.
"""

from __future__ import annotations

from typing import Any

import structlog

from cairnly_sdk.registry import SimpleRegistryClient, SyncRegistryClient

logger = structlog.get_logger(__name__)


def _get_settings():
    from cairnly_sdk.core.config import Settings
    return Settings()


def _registry_url(value: str | None = None) -> str:
    if value:
        return value
    return str(_get_settings().registry_url or "http://localhost:8001")


def _extract_endpoint_url(service_data: dict[str, Any] | None) -> str | None:
    if not service_data:
        return None
    endpoint_url = service_data.get("endpoint_url")
    return str(endpoint_url) if endpoint_url else None


async def resolve_service_endpoint(
    service_name: str,
    *,
    registry_url: str | None = None,
) -> str | None:
    """Resolve a service name to its endpoint URL via the registry SDK."""
    client = SimpleRegistryClient(_registry_url(registry_url))
    try:
        async with client:
            result = await client.discover(service_name)
            return _extract_endpoint_url(result)
    except Exception as exc:
        logger.warning(
            "Failed to resolve service endpoint",
            service_name=service_name, error=str(exc),
        )
        return None


def resolve_service_endpoint_sync(
    service_name: str,
    *,
    registry_url: str | None = None,
    timeout_seconds: float = 2.0,
) -> str | None:
    """Sync resolver for startup paths that can't `await`."""
    try:
        client = SyncRegistryClient(
            _registry_url(registry_url),
            timeout_seconds=timeout_seconds,
        )
        return _extract_endpoint_url(client.discover(service_name))
    except Exception as exc:
        logger.warning(
            "Failed to resolve service endpoint (sync)",
            service_name=service_name, error=str(exc),
        )
        return None
