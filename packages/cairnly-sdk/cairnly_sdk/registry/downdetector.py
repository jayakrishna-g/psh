"""Downdetector-facing SDK methods -- discovery + MCP server status."""

from __future__ import annotations

from typing import Any

import aiohttp


class DowndetectorOps:
    """Mixin providing discovery + status endpoints.

    Combined with `HttpSessionMixin` inside `RegistryHTTPClient`.
    """

    registry_url: str

    async def _get_session(self) -> aiohttp.ClientSession:  # pragma: no cover - mixed in
        raise NotImplementedError

    async def _headers(  # pragma: no cover - mixed in
        self,
    ) -> dict[str, str]:
        raise NotImplementedError

    # ── Discovery ────────────────────────────────────────────────────

    async def discover_service(
        self,
        service_name: str,
        *,
        timeout: int = 10,
    ) -> dict[str, Any] | None:
        """Resolve a single service to its runtime endpoint."""
        session = await self._get_session()
        async with session.get(
            f"{self.registry_url}/discovery/{service_name}",
            headers=await self._headers(),
            timeout=aiohttp.ClientTimeout(total=timeout),
        ) as response:
            return await response.json() if response.status == 200 else None

    async def list_services(
        self,
        include_inactive: bool = False,
        *,
        timeout: int = 10,
    ) -> list[dict[str, Any]]:
        """List services enriched with live status."""
        session = await self._get_session()
        params = {"include_inactive": str(include_inactive).lower()}
        async with session.get(
            f"{self.registry_url}/discovery/services",
            params=params,
            headers=await self._headers(),
            timeout=aiohttp.ClientTimeout(total=timeout),
        ) as response:
            return await response.json() if response.status == 200 else []

    # ── Status ───────────────────────────────────────────────────────

    async def get_server_status(
        self,
        server_id: str,
        *,
        timeout: int = 10,
    ) -> dict[str, Any]:
        session = await self._get_session()
        async with session.get(
            f"{self.registry_url}/status/mcp-servers/{server_id}",
            headers=await self._headers(),
            timeout=aiohttp.ClientTimeout(total=timeout),
        ) as response:
            return await response.json() if response.status == 200 else {}

    # ── Registry health ──────────────────────────────────────────────

    async def health_check(self, *, timeout: int = 5) -> dict[str, Any]:
        session = await self._get_session()
        try:
            async with session.get(
                f"{self.registry_url}/health",
                headers=await self._headers(),
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as response:
                if response.status == 200:
                    return await response.json()
                return {"status": "unhealthy", "error": f"Status {response.status}"}
        except Exception as e:
            return {"status": "unhealthy", "error": str(e)}
