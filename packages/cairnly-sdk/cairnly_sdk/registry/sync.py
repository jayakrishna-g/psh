"""Sync registry SDK -- only for startup paths that cannot `await`.

Use `SimpleRegistryClient` for everything else. This wrapper exists
because the SDK bootstrap in `packages/cairnly-sdk/cairnly_sdk` needs to resolve MCP server
endpoints before the event loop is running.
"""

from __future__ import annotations

from typing import Any

import httpx2
import structlog

from ._http import _bootstrap_registry_url

logger = structlog.get_logger(__name__)


class SyncRegistryClient:
    """Blocking subset of the registry SDK."""

    def __init__(
        self,
        registry_url: str | None = None,
        *,
        timeout_seconds: float = 5.0,
    ) -> None:
        self.registry_url = (registry_url or _bootstrap_registry_url()).rstrip("/")
        self.timeout = timeout_seconds
        self.logger = logger.bind(component="sync_registry_client")

    # ── Discovery ────────────────────────────────────────────────────

    def discover(
        self,
        service_name: str,
    ) -> dict[str, Any] | None:
        try:
            with httpx2.Client(
                timeout=self.timeout,
            ) as client:
                response = client.get(f"{self.registry_url}/discovery/{service_name}")
                return response.json() if response.status_code == 200 else None
        except Exception as exc:
            logger.warning(
                "Sync discover failed", service_name=service_name, error=str(exc),
            )
            return None
