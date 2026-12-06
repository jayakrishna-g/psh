"""Marketplace SDK client.

`Marketplacer` owns catalog reads/writes and privileged internal manifest
resolution. Registry clients should only be used for discovery/status.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import quote

import httpx2
import structlog

logger = structlog.get_logger(__name__)

AsyncHeadersProvider = Callable[[], Awaitable[dict[str, str]]]
_HOP_BY_HOP_HEADERS = {
    "authorization",
    "connection",
    "host",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}


def _model_path_id(llm_id: str) -> str:
    # Decode-once and decode-twice routers must see exactly one identifier.
    if (not llm_id or llm_id in {".", ".."}
            or any(char in "/\\?#%" or char.isspace() or ord(char) < 32 or ord(char) == 127 for char in llm_id)):
        raise MarketplaceResolveError(400, "Invalid model identifier")
    return quote(llm_id, safe="")


def _unhealthy_marketplace() -> dict[str, Any]:
    return {
        "status": "unhealthy",
        "redis_healthy": False,
        "mongo_healthy": False,
    }


def _check_healthy(value: Any, *, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, dict):
        ok = value.get("ok")
        if isinstance(ok, bool):
            return ok
    return default


def _readiness_check_healthy(
    checks: Any,
    *names: str,
    default: bool,
) -> bool:
    if isinstance(checks, dict):
        for name in names:
            if name in checks:
                return _check_healthy(checks[name], default=default)
    return default


def _normalize_marketplace_health(
    payload: dict[str, Any] | None,
    *,
    reachable: bool,
) -> dict[str, Any]:
    if not payload:
        return _unhealthy_marketplace()

    raw_status = str(payload.get("status", "")).lower()
    if raw_status in {"ok", "healthy"}:
        marketplace_healthy = reachable
    elif raw_status in {"unavailable", "unhealthy"}:
        marketplace_healthy = False
    else:
        marketplace_healthy = reachable

    checks = payload.get("checks")
    redis_healthy = (
        bool(payload["redis_healthy"])
        if "redis_healthy" in payload
        else _readiness_check_healthy(
            checks,
            "redis_alive",
            "redis",
            "cache_alive",
            "cache",
            default=marketplace_healthy,
        )
    )
    mongo_healthy = (
        bool(payload["mongo_healthy"])
        if "mongo_healthy" in payload
        else _readiness_check_healthy(
            checks,
            "mongo_alive",
            "mongo",
            "database_alive",
            "database",
            default=marketplace_healthy,
        )
    )

    return {
        "status": "healthy" if marketplace_healthy else "unhealthy",
        "redis_healthy": redis_healthy,
        "mongo_healthy": mongo_healthy,
    }


class CatalogReader(Protocol):
    async def list_store_runtime_servers(
        self,
        *,
        user_email: str | None = None,
    ) -> list[dict[str, Any]]: ...
    async def get_all_servers(self) -> list[dict[str, Any]]: ...
    async def get_server(self, server_id: str) -> dict[str, Any] | None: ...
    async def health_check(self) -> dict[str, Any]: ...


@dataclass
class ForwardedResponse:
    status_code: int
    content: bytes
    content_type: str | None = None


class MarketplaceResolveError(Exception):
    def __init__(self, status_code: int, message: str, *, route_unavailable: bool = False,
                 error_type: str | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.route_unavailable = route_unavailable
        self.error_type = error_type


def _resolution_error_type(response: httpx2.Response) -> str | None:
    try:
        payload = response.json()
        detail = payload.get("detail")
        if not isinstance(detail, dict) and isinstance(payload.get("error"), dict):
            detail = payload["error"].get("details")
        code = detail.get("code") if isinstance(detail, dict) else None
        if code in {"model_config_error", "identity_required", "resolver_auth_error", "model_access_denied", "model_access_pending", "model_access_revoked", "model_access_unavailable"}:
            return code
    except (ValueError, AttributeError):
        pass
    return "resolver_auth_error" if response.status_code in {401, 403} else None


class Marketplacer:
    """HTTP client for the standalone marketplace service.

    The canonical pattern is no-arg construction -- ``Marketplacer()`` --
    which self-resolves the URL through the SDK service-discovery locator.
    Passing ``marketplace_url=`` is still supported for tests and overrides.
    """

    def __init__(
        self,
        marketplace_url: str | None = None,
        *,
        headers_provider: AsyncHeadersProvider | None = None,
        timeout_seconds: float = 15.0,
        locator: object | None = None,
        transport: httpx2.AsyncBaseTransport | None = None,
    ) -> None:
        self.marketplace_url = marketplace_url.rstrip("/") if marketplace_url else None
        self.headers_provider = headers_provider
        self.timeout_seconds = timeout_seconds
        # Transport for the pooled client. The SDK stays agnostic about where
        # trust, proxy routing and pool recovery come from — an embedder passes
        # its own transport (the runtime passes its process-wide one from
        # local_runtime.network.http); None keeps httpx2's default behavior.
        self._transport = transport
        self._client: httpx2.AsyncClient | None = None
        # Lazily-resolved when marketplace_url is None. Test hook accepts an
        # already-built locator; otherwise the process-default is used.
        self._locator = locator
        self.logger = logger.bind(component="marketplacer")

    async def _ensure_resolved(self) -> str:
        if self.marketplace_url:
            return self.marketplace_url
        # Lazy import to avoid a hard cycle: discovery.locator does not
        # import marketplace, but we want the dependency direction explicit.
        from cairnly_sdk.discovery import get_default_locator

        locator = self._locator or get_default_locator()
        url = await locator.resolve("marketplace")
        self.marketplace_url = url.rstrip("/")
        return self.marketplace_url

    async def _get_client(self) -> httpx2.AsyncClient:
        if self._client is None:
            base = await self._ensure_resolved()
            # Only pass `transport=` when one was supplied: httpx2 treats an
            # explicit transport as authoritative and stops reading `verify=`
            # and the proxy environment, so None must mean "httpx2 defaults".
            kwargs: dict[str, Any] = {}
            if self._transport is not None:
                kwargs["transport"] = self._transport
            self._client = httpx2.AsyncClient(
                base_url=base,
                timeout=self.timeout_seconds,
                follow_redirects=False,
                **kwargs,
            )
        return self._client

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def _headers(
        self,
        *,
        headers: dict[str, str] | None = None,
    ) -> dict[str, str]:
        if headers is not None:
            return dict(headers)
        if self.headers_provider:
            return dict(await self.headers_provider())
        return {}

    async def _get_json(
        self,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        params: Mapping[str, Any] | None = None,
        timeout: float | None = None,
        raise_on_error: bool = False,
    ) -> Any:
        client = await self._get_client()
        try:
            response = await client.get(
                path,
                params=params,
                headers=await self._headers(
                    headers=headers,
                ),
                timeout=timeout or self.timeout_seconds,
            )
            if response.status_code == 404:
                return None
            response.raise_for_status()
            return response.json()
        except (httpx2.HTTPError, ValueError) as exc:
            if isinstance(exc, ValueError) and not raise_on_error:
                raise
            if raise_on_error:
                response = getattr(exc, "response", None)
                error_type = _resolution_error_type(response) if response is not None else None
                code = response.status_code if error_type in {"model_config_error", "model_access_denied", "model_access_pending", "model_access_revoked", "model_access_unavailable"} else 503
                raise MarketplaceResolveError(code, "Marketplace lookup unavailable",
                                              error_type=error_type) from exc
            self.logger.warning("Marketplace request failed", path=path, error=str(exc))
            return None

    async def _get_admin_list(self, path: str, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(path, timeout=timeout)
        if payload is None:
            raise RuntimeError(f"Marketplace admin list request failed: {path}")
        if not isinstance(payload, list):
            raise RuntimeError(f"Marketplace admin list request returned non-list payload: {path}")
        return payload

    async def _get_admin_object(self, path: str, *, timeout: int = 10) -> dict[str, Any]:
        payload = await self._get_json(path, timeout=timeout)
        if payload is None:
            raise RuntimeError(f"Marketplace admin object request failed: {path}")
        if not isinstance(payload, dict):
            raise RuntimeError(f"Marketplace admin object request returned non-object payload: {path}")
        return payload

    # ── Internal catalog reader API used by registry/downdetector ───────

    async def list_store_runtime_servers(
        self,
        *,
        user_email: str | None = None,
        timeout: int = 10,
    ) -> list[dict[str, Any]]:
        params = {"user_email": user_email} if user_email else None
        payload = await self._get_json(
            "/internal/catalog/runtime/mcp-servers",
            params=params,
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def get_all_servers(self) -> list[dict[str, Any]]:
        payload = await self._get_json("/internal/catalog/mcp-servers")
        return payload if isinstance(payload, list) else []

    async def get_server(self, server_id: str) -> dict[str, Any] | None:
        payload = await self._get_json(
            f"/internal/catalog/mcp-servers/{server_id}",
        )
        return payload if isinstance(payload, dict) else None

    async def health_check(self) -> dict[str, Any]:
        client = await self._get_client()
        try:
            response = await client.get("/ready", timeout=self.timeout_seconds)
        except httpx2.HTTPError as exc:
            self.logger.warning("Marketplace readiness request failed", error=str(exc))
            return _unhealthy_marketplace()

        if response.status_code == 404:
            payload = await self._get_json("/health")
            return _normalize_marketplace_health(
                payload if isinstance(payload, dict) else None,
                reachable=isinstance(payload, dict),
            )

        try:
            payload = response.json()
        except ValueError:
            payload = None

        return _normalize_marketplace_health(
            payload if isinstance(payload, dict) else None,
            reachable=200 <= response.status_code < 400,
        )

    # ── Public catalog reads ────────────────────────────────────────────

    async def get_catalog_llm(
        self,
        llm_id: str,
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 10,
        strict: bool = False,
    ) -> dict[str, Any] | None:
        payload = await self._get_json(
            f"/catalog/llms/{_model_path_id(llm_id)}",
            headers=headers,
            timeout=timeout,
            raise_on_error=strict,
        )
        if strict and payload is not None and not isinstance(payload, dict):
            raise MarketplaceResolveError(503, "Marketplace lookup returned invalid data")
        return payload if isinstance(payload, dict) else None

    async def list_catalog_llms(
        self,
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 10,
        strict: bool = False,
    ) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/catalog/llms",
            headers=headers,
            timeout=timeout,
            raise_on_error=strict,
        )
        if strict and not isinstance(payload, list):
            raise MarketplaceResolveError(503, "Marketplace catalog returned invalid data")
        return payload if isinstance(payload, list) else []

    async def get_incognito_llm_catalog(
        self,
        *,
        headers: dict[str, str] | None = None,
        path: str = "/catalog/llm/incognito-models",
        timeout: int = 10,
    ) -> dict[str, Any] | None:
        """Return the independently managed Incognito model manifest."""
        payload = await self._get_json(
            path,
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else None

    async def get_llm_provider_presets(
        self,
        *,
        headers: dict[str, str] | None = None,
        path: str = "/catalog/llm/provider-presets",
        timeout: int = 10,
    ) -> dict[str, Any]:
        payload = await self._get_json(
            path,
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else {"version": 1, "providers": []}

    async def get_llm_prices(
        self,
        *,
        headers: dict[str, str] | None = None,
        path: str = "/catalog/llm/prices",
        timeout: int = 10,
    ) -> dict[str, Any]:
        payload = await self._get_json(
            path,
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else {"source": None, "models": {}}

    async def get_catalog_server(
        self,
        server_id: str,
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 10,
    ) -> dict[str, Any] | None:
        payload = await self._get_json(
            f"/catalog/mcp-servers/{server_id}",
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else None

    async def list_catalog_servers(
        self,
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 10,
    ) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/catalog/mcp-servers",
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def list_catalog_skills(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json("/catalog/skills", timeout=timeout)
        return payload if isinstance(payload, list) else []

    async def record_catalog_download(
        self,
        body: dict[str, Any],
        *,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            "/catalog/downloads",
            json_body=body,
            timeout=timeout,
        )

    async def rate_catalog_item(
        self,
        body: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            "/catalog/ratings",
            json_body=body,
            headers=headers,
            timeout=timeout,
        )

    # ── Internal admin catalog API ─────────────────────────────────────

    async def admin_list_skills(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/internal/admin/catalog/skills",
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def admin_get_skill(
        self,
        skill_id: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/skills/{quote(skill_id, safe='')}",
            timeout=timeout,
        )

    async def admin_create_skill(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/skills?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_skill(
        self,
        skill_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/skills/{quote(skill_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_skill(
        self,
        skill_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/skills/{quote(skill_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_restore_skill(
        self,
        skill_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/skills/{quote(skill_id, safe='')}/restore?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_get_verified_community(self, *, timeout: int = 15) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            "/internal/admin/catalog/verified-community",
            timeout=timeout,
        )

    async def admin_set_verified_group(
        self,
        visible: bool,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/verified-community/group?actor_email={quote(actor_email, safe='')}",
            json_body={"visible": bool(visible)},
            timeout=timeout,
        )

    async def admin_set_verified_publisher(
        self,
        source: str,
        hidden: bool,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/verified-community/publishers/{quote(source, safe='')}"
            f"?actor_email={quote(actor_email, safe='')}",
            json_body={"hidden": bool(hidden)},
            timeout=timeout,
        )

    async def admin_set_verified_skill(
        self,
        skill_id: str,
        hidden: bool | None,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/verified-community/skills/{quote(skill_id, safe='')}"
            f"?actor_email={quote(actor_email, safe='')}",
            json_body={"hidden": None if hidden is None else bool(hidden)},
            timeout=timeout,
        )

    # ── Reviewed skills (import, review, sources, versions) ───────────

    async def _admin_skill_call(
        self,
        method: str,
        path: str,
        *,
        actor_email: str | None = None,
        json_body: Any = None,
        query: dict[str, str] | None = None,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        params = dict(query or {})
        if actor_email is not None:
            params["actor_email"] = actor_email
        suffix = "&".join(f"{key}={quote(value, safe='')}" for key, value in params.items() if value)
        full = f"/internal/admin/catalog{path}" + (f"?{suffix}" if suffix else "")
        return await self.proxy_catalog_request(method, full, json_body=json_body, timeout=timeout)

    async def admin_preview_skill_import(self, url: str, *, timeout: int = 120) -> tuple[int, Any | None]:
        return await self._admin_skill_call("POST", "/skills/import/preview", json_body={"url": url}, timeout=timeout)

    async def admin_import_skill(
        self, body: dict[str, Any], *, actor_email: str, timeout: int = 120
    ) -> tuple[int, Any | None]:
        return await self._admin_skill_call(
            "POST", "/skills/import", actor_email=actor_email, json_body=body, timeout=timeout
        )

    async def admin_list_skill_revisions(
        self,
        *,
        status: str | None = None,
        skill_id: str | None = None,
        limit: int = 500,
        full: bool = False,
        scan_summary: bool = False,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        """``full`` includes each revision's file list and SKILL.md; summaries carry ``file_count``.
        ``scan_summary`` returns only ids, status and the scan's status, decision and risk tier."""
        return await self._admin_skill_call(
            "GET",
            "/skill-revisions",
            query={
                "status": status or "",
                "skill_id": skill_id or "",
                "limit": str(limit),
                "full": "true" if full else "false",
                "scan_summary": "true" if scan_summary else "",
            },
            timeout=timeout,
        )

    async def admin_skill_scan_status(self, *, timeout: int = 15) -> tuple[int, Any | None]:
        return await self._admin_skill_call("GET", "/skill-scan/status", timeout=timeout)

    async def admin_get_skill_revision(self, revision_id: str, *, timeout: int = 15) -> tuple[int, Any | None]:
        return await self._admin_skill_call("GET", f"/skill-revisions/{quote(revision_id, safe='')}", timeout=timeout)

    async def admin_review_skill_revision(
        self,
        revision_id: str,
        action: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 180,
    ) -> tuple[int, Any | None]:
        """``action`` is approve, reject, withdraw or rescan."""
        if action not in ("approve", "reject", "withdraw", "rescan"):
            raise ValueError(f"unknown review action {action!r}")
        return await self._admin_skill_call(
            "POST",
            f"/skill-revisions/{quote(revision_id, safe='')}/{action}",
            actor_email=actor_email,
            json_body=body,
            timeout=timeout,
        )

    async def admin_list_skill_sources(self, *, timeout: int = 15) -> tuple[int, Any | None]:
        return await self._admin_skill_call("GET", "/skill-sources", timeout=timeout)

    async def admin_update_skill_source(
        self, source_id: str, body: dict[str, Any], *, actor_email: str, timeout: int = 15
    ) -> tuple[int, Any | None]:
        return await self._admin_skill_call(
            "PATCH", f"/skill-sources/{quote(source_id, safe='')}", actor_email=actor_email, json_body=body, timeout=timeout
        )

    async def admin_sync_skill_source(
        self, source_id: str, *, actor_email: str, timeout: int = 300
    ) -> tuple[int, Any | None]:
        return await self._admin_skill_call(
            "POST", f"/skill-sources/{quote(source_id, safe='')}/sync", actor_email=actor_email, timeout=timeout
        )

    async def admin_get_skill_versions(self, skill_id: str, *, timeout: int = 15) -> tuple[int, Any | None]:
        return await self._admin_skill_call("GET", f"/skill-versions/{quote(skill_id, safe='/')}", timeout=timeout)

    async def admin_rollback_skill(
        self, skill_id: str, body: dict[str, Any], *, actor_email: str, timeout: int = 15
    ) -> tuple[int, Any | None]:
        return await self._admin_skill_call(
            "POST", f"/skill-rollback/{quote(skill_id, safe='/')}", actor_email=actor_email, json_body=body, timeout=timeout
        )

    async def admin_set_skill_listing(
        self, skill_id: str, listing: str, *, actor_email: str, timeout: int = 15
    ) -> tuple[int, Any | None]:
        return await self._admin_skill_call(
            "PUT",
            f"/skill-listing/{quote(skill_id, safe='/')}",
            actor_email=actor_email,
            json_body={"listing": listing},
            timeout=timeout,
        )

    async def admin_list_workspace_templates(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            "/internal/admin/catalog/workspace-templates",
            timeout=timeout,
        )

    async def admin_create_workspace_template(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/workspace-templates?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_workspace_template(
        self,
        template_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/workspace-templates/{quote(template_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_workspace_template(
        self,
        template_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/workspace-templates/{quote(template_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_restore_workspace_template(
        self,
        template_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/workspace-templates/{quote(template_id, safe='')}/restore?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_list_models(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/internal/admin/catalog/models",
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def admin_list_incognito_models(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/internal/admin/catalog/incognito-models",
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def admin_list_providers(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(
            "/internal/admin/catalog/providers",
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def admin_catalog_summary(self, *, timeout: int = 10) -> dict[str, Any]:
        payload = await self._get_json(
            "/internal/admin/catalog/summary",
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else {}

    async def admin_list_audit_events(self, *, limit: int = 50, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json(
            f"/internal/admin/catalog/audit-events?limit={limit}",
            timeout=timeout,
        )
        return payload if isinstance(payload, list) else []

    async def admin_list_trash(self, *, timeout: int = 10) -> dict[str, Any]:
        payload = await self._get_json(
            "/internal/admin/catalog/trash",
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else {
            "tools": [],
            "models": [],
            "incognito_models": [],
            "skills": [],
            "workspace_templates": [],
        }

    async def admin_restore_tool(
        self,
        server_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}/restore?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_restore_model(
        self,
        llm_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/models/{quote(llm_id, safe='')}/restore?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_restore_incognito_model(
        self,
        llm_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/incognito-models/{quote(llm_id, safe='')}/restore?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_list_bots(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        payload = await self._get_json("/internal/admin/catalog/bots", timeout=timeout)
        return payload if isinstance(payload, list) else []

    async def admin_create_bot(
        self, body: dict[str, Any], *, actor_email: str, timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST", f"/internal/admin/catalog/bots?actor_email={quote(actor_email, safe='')}",
            json_body=body, timeout=timeout,
        )

    async def admin_update_bot(
        self, bot_id: str, body: dict[str, Any], *, actor_email: str, timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT", f"/internal/admin/catalog/bots/{quote(bot_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body, timeout=timeout,
        )

    async def admin_delete_bot(
        self, bot_id: str, *, actor_email: str, timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE", f"/internal/admin/catalog/bots/{quote(bot_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_list_tools(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            "/internal/admin/catalog/tools",
            timeout=timeout,
        )

    async def admin_list_mcp_servers(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            "/internal/admin/catalog/mcp-servers",
            timeout=timeout,
        )

    async def admin_get_tool(
        self,
        server_id: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}",
            timeout=timeout,
        )

    async def admin_get_tool_dependencies(
        self,
        server_id: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}/dependencies",
            timeout=timeout,
        )

    async def admin_create_tool(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/tools?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_tool(
        self,
        server_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_toggle_tool_listing(
        self,
        server_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}/toggle?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_tool(
        self,
        server_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/tools/{quote(server_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_update_mcp_url(
        self,
        server_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/mcp-servers/{quote(server_id, safe='')}/url?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_get_model(
        self,
        llm_id: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/models/{quote(llm_id, safe='')}",
            timeout=timeout,
        )

    async def admin_create_model(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/models?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_model(
        self,
        llm_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/models/{quote(llm_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_toggle_model_visibility(
        self,
        llm_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/models/{quote(llm_id, safe='')}/toggle?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_model(
        self,
        llm_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/models/{quote(llm_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_get_incognito_model(
        self,
        llm_id: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/incognito-models/{quote(llm_id, safe='')}",
            timeout=timeout,
        )

    async def admin_create_incognito_model(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/incognito-models?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_incognito_model(
        self,
        llm_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/incognito-models/{quote(llm_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_toggle_incognito_model(
        self,
        llm_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/incognito-models/{quote(llm_id, safe='')}/toggle?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_incognito_model(
        self,
        llm_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/incognito-models/{quote(llm_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_get_provider(
        self,
        kind: str,
        *,
        timeout: int = 10,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/providers/{quote(kind, safe='')}",
            timeout=timeout,
        )

    async def admin_create_provider(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/providers?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_provider(
        self,
        kind: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/providers/{quote(kind, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_provider(
        self,
        kind: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/providers/{quote(kind, safe='')}?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_list_desktop_update_sources(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            "/internal/admin/catalog/desktop-update-sources",
            timeout=timeout,
        )

    async def admin_list_desktop_update_source_templates(self, *, timeout: int = 10) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            "/internal/admin/catalog/desktop-update-source-templates",
            timeout=timeout,
        )

    async def admin_list_secrets(self, *, timeout: int = 10) -> dict[str, Any]:
        return await self._get_admin_object(
            "/internal/admin/catalog/secrets",
            timeout=timeout,
        )

    async def admin_upsert_secret(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/secrets?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_delete_secret(
        self,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "DELETE",
            f"/internal/admin/catalog/secrets?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_create_desktop_update_source(
        self,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/desktop-update-sources?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_update_desktop_update_source(
        self,
        source_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            f"/internal/admin/catalog/desktop-update-sources/{quote(source_id, safe='')}?actor_email={quote(actor_email, safe='')}",
            json_body=body,
            timeout=timeout,
        )

    async def admin_list_desktop_update_builds(
        self,
        source_id: str,
        channel: str,
        *,
        timeout: int = 60,
    ) -> list[dict[str, Any]]:
        return await self._get_admin_list(
            f"/internal/admin/catalog/desktop-update-sources/{quote(source_id, safe='')}/builds?channel={quote(channel, safe='')}",
            timeout=timeout,
        )

    async def admin_activate_desktop_update_build(
        self,
        source_id: str,
        channel: str,
        build_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            (
                f"/internal/admin/catalog/desktop-update-sources/{quote(source_id, safe='')}"
                f"/builds/{quote(channel, safe='')}/{quote(build_id, safe='')}/activate"
                f"?actor_email={quote(actor_email, safe='')}"
            ),
            timeout=timeout,
        )

    async def admin_activate_desktop_update_source(
        self,
        source_id: str,
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            f"/internal/admin/catalog/desktop-update-sources/{quote(source_id, safe='')}/activate?actor_email={quote(actor_email, safe='')}",
            timeout=timeout,
        )

    async def admin_get_release_notes(
        self,
        channel: str,
        build_id: str,
        *,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "GET",
            f"/internal/admin/catalog/desktop-update-builds/{quote(channel, safe='')}/{quote(build_id, safe='')}/release-notes",
            timeout=timeout,
        )

    async def admin_generate_release_notes(
        self,
        channel: str,
        build_id: str,
        *,
        actor_email: str,
        force: bool = False,
        # Unlike other catalog calls, this one does a live LLM completion plus
        # (for commits with no build-time mr_id) a GitLab lookup per commit,
        # sequentially -- a wide commit range can genuinely take over a
        # minute. 60s (this SDK's usual default) was observed timing out here
        # on a real, successful ~90s generate.
        timeout: int = 180,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "POST",
            (
                f"/internal/admin/catalog/desktop-update-builds/{quote(channel, safe='')}"
                f"/{quote(build_id, safe='')}/release-notes/generate"
                f"?actor_email={quote(actor_email, safe='')}&force={'true' if force else 'false'}"
            ),
            timeout=timeout,
        )

    async def admin_save_release_notes(
        self,
        channel: str,
        build_id: str,
        body: dict[str, Any],
        *,
        actor_email: str,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        return await self.proxy_catalog_request(
            "PUT",
            (
                f"/internal/admin/catalog/desktop-update-builds/{quote(channel, safe='')}"
                f"/{quote(build_id, safe='')}/release-notes"
                f"?actor_email={quote(actor_email, safe='')}"
            ),
            json_body=body,
            timeout=timeout,
        )

    async def admin_publish_release_notes(
        self,
        channel: str,
        build_id: str,
        *,
        actor_email: str,
        chat_ids: list[str] | None = None,
        include_mrs: bool = False,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        query = f"?actor_email={quote(actor_email, safe='')}"
        for chat_id in chat_ids or []:
            query += f"&chat_ids={quote(chat_id, safe='')}"
        if include_mrs:
            query += "&include_mrs=true"
        return await self.proxy_catalog_request(
            "POST",
            (
                f"/internal/admin/catalog/desktop-update-builds/{quote(channel, safe='')}"
                f"/{quote(build_id, safe='')}/release-notes/publish{query}"
            ),
            timeout=timeout,
        )

    async def get_catalog_summary(
        self,
        *,
        headers: dict[str, str] | None = None,
        timeout: int = 10,
    ) -> dict[str, Any]:
        payload = await self._get_json(
            "/catalog/summary",
            headers=headers,
            timeout=timeout,
        )
        return payload if isinstance(payload, dict) else {}

    async def is_stale(self, since: int, *, timeout: int = 5) -> tuple[bool, int]:
        client = await self._get_client()
        try:
            response = await client.get(
                "/catalog/is-stale",
                params={"since": since},
                timeout=timeout,
            )
            if response.status_code != 200:
                return True, since
            data = response.json()
            return bool(data.get("stale", True)), int(data.get("version", since))
        except httpx2.HTTPError:
            return True, since

    # ── Internal privileged APIs ────────────────────────────────────────

    async def get_internal_llm(
        self,
        llm_id: str,
        *,
        timeout: int = 10,
        strict: bool = False,
    ) -> dict[str, Any] | None:
        payload = await self._get_json(
            f"/internal/llms/{_model_path_id(llm_id)}",
            timeout=timeout,
            raise_on_error=strict,
        )
        return payload if isinstance(payload, dict) else None

    async def resolve_llm(
        self,
        llm_id: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Resolve a model using the caller's authenticated service mesh context."""
        model_path = _model_path_id(llm_id)
        try:
            # A total deadline also bounds slow discovery/headers and trickle reads.
            async with asyncio.timeout(self.timeout_seconds):
                client = await self._get_client()
                request = client.build_request(
                    "POST", f"/internal/llms/{model_path}/resolve",
                    headers=await self._headers(headers=headers),
                    timeout=httpx2.Timeout(self.timeout_seconds, connect=min(self.timeout_seconds, 5.0),
                                          pool=min(self.timeout_seconds, 2.0),
                                          write=min(self.timeout_seconds, 5.0)),
                )
                response = await client.send(request)
        except (httpx2.HTTPError, TimeoutError, ValueError) as exc:
            raise MarketplaceResolveError(503, "Marketplace resolver unavailable") from exc
        if response.status_code != 200:
            route_unavailable = False
            if response.status_code == 404:
                try:
                    route_unavailable = response.json().get("detail") == "Not Found"
                except (ValueError, AttributeError):
                    pass
            raise MarketplaceResolveError(
                response.status_code, "Model resolution failed",
                route_unavailable=route_unavailable,
                error_type=_resolution_error_type(response),
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise MarketplaceResolveError(503, "Marketplace resolver returned invalid JSON") from exc
        if not isinstance(payload, dict):
            raise MarketplaceResolveError(503, "Marketplace resolver returned invalid data")
        return payload

    async def resolve_mcp_urls(
        self,
        aliases: dict[str, str],
        *,
        timeout: int = 10,
    ) -> dict[str, str | None]:
        client = await self._get_client()
        try:
            response = await client.post(
                "/internal/resolve-mcp-urls",
                json=aliases,
                headers=await self._headers(),
                timeout=timeout,
            )
            return response.json() if response.status_code == 200 else {}
        except httpx2.HTTPError as exc:
            self.logger.warning("Marketplace MCP resolution failed", error=str(exc))
            return {}

    # ── Generic passthroughs ────────────────────────────────────────────

    async def proxy_catalog_request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
        timeout: int = 15,
    ) -> tuple[int, Any | None]:
        client = await self._get_client()
        response = await client.request(
            method,
            path,
            headers=await self._headers(headers=headers),
            json=json_body,
            timeout=timeout,
        )
        text = response.text
        if not text:
            return response.status_code, None
        try:
            return response.status_code, json.loads(text)
        except json.JSONDecodeError:
            return response.status_code, text

    async def forward_request(
        self,
        method: str,
        path: str,
        *,
        params: list[tuple[str, str]] | None = None,
        content: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> ForwardedResponse:
        client = await self._get_client()
        upstream_headers = {
            key: value
            for key, value in (headers or {}).items()
            if key.lower() not in _HOP_BY_HOP_HEADERS
        }
        upstream_headers.update(await self._headers())
        response = await client.request(
            method,
            path,
            params=params,
            content=content,
            headers=upstream_headers or None,
        )
        return ForwardedResponse(
            status_code=response.status_code,
            content=response.content,
            content_type=response.headers.get("content-type"),
        )

    async def __aenter__(self):
        await self._get_client()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        await self.close()


__all__ = [
    "CatalogReader",
    "ForwardedResponse",
    "Marketplacer",
]
