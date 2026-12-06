"""Store proxy routes backed by the API gateway."""

from __future__ import annotations

from typing import Any
from urllib.parse import quote, urlencode

import structlog
from fastapi import APIRouter, HTTPException
from local_runtime.deps import AuthFacadeDep, GatewayProxyDep, LlmRegistryDep, SettingsDep
from local_runtime.gateway.proxy import GatewayProxyError
from local_runtime.marketplace import public_catalogs
from local_runtime.mcp.defaults import enabled_runtime_default_mcp_metadata
from local_runtime.network import errors as http_errors
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.skills.reviewed_install import SUPPORTED_INSTALL_TYPES
from local_runtime.workspace_templates.http_router import (
    refresh_exploration_workspace_template_cache,
)

router = APIRouter(prefix="/api/store", tags=["store"])
logger = structlog.get_logger(__name__)


def _build_path(path: str, query: dict[str, Any] | None = None) -> str:
    if not query:
        return path
    filtered = {
        key: str(value).lower() if isinstance(value, bool) else str(value)
        for key, value in query.items()
        if value is not None
    }
    if not filtered:
        return path
    return f"{path}?{urlencode(filtered)}"


def _with_install_types(path: str) -> str:
    """Ask for skill listings this runtime can install: uploaded skills are
    listed only to clients that install ``marketplace_archive``."""
    types = urlencode([("supported_install_types", value) for value in SUPPORTED_INSTALL_TYPES])
    return f"{path}{'&' if '?' in path else '?'}{types}"


async def _proxy_gateway_json(
    gateway: GatewayProxyDep,
    *,
    method: str,
    path: str,
    json_body: dict[str, Any] | None = None,
) -> Any:
    try:
        return await gateway.request_json(
            method=method,
            path=path,
            json_body=json_body,
        )
    except (GatewayProxyError, *http_errors.HTTPStatusError):
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/mcp-servers", operation_id="list_mcp_servers")
async def list_mcp_servers(
    gateway: GatewayProxyDep,
    marketplace_only: bool = False,
) -> list[dict[str, Any]]:
    path = _build_path(
        "/v1/store/mcp-servers",
        {"marketplace_only": marketplace_only} if marketplace_only else None,
    )
    payload = await _proxy_gateway_json(gateway, method="GET", path=path)
    return payload if isinstance(payload, list) else []


@router.get("/skills", operation_id="list_skills")
async def list_skills(gateway: GatewayProxyDep) -> list[dict[str, Any]]:
    payload = await _proxy_gateway_json(gateway, method="GET", path=_with_install_types("/v1/store/skills"))
    return payload if isinstance(payload, list) else []


@router.get("/skills/catalog", operation_id="list_catalog_skills")
async def list_catalog_skills(
    gateway: GatewayProxyDep,
    store_type: str = "in_house",
    q: str = "",
    limit: int = 50,
    page: int = 0,
) -> dict[str, Any]:
    limit = max(1, min(limit, 200))
    page = max(0, page)
    path = _build_path(
        "/v1/store/skills/catalog",
        {
            "store_type": store_type,
            "q": q,
            "limit": limit,
            "page": page,
        },
    )
    payload = await _proxy_gateway_json(gateway, method="GET", path=_with_install_types(path))
    return payload if isinstance(payload, dict) else {"items": []}


@router.post("/skills/resolve-install", operation_id="resolve_skill_install")
async def resolve_skill_install(
    gateway: GatewayProxyDep,
    body: dict[str, Any],
) -> dict[str, Any]:
    payload = await _proxy_gateway_json(
        gateway,
        method="POST",
        path="/v1/store/skills/resolve-install",
        json_body=body,
    )
    return payload if isinstance(payload, dict) else {}


@router.get("/aif/skills", operation_id="list_aif_skills")
async def list_aif_skills(gateway: GatewayProxyDep) -> dict[str, Any]:
    payload = await _proxy_gateway_json(gateway, method="GET", path="/v1/store/aif/skills")
    return payload if isinstance(payload, dict) else {"items": []}


@router.get("/aif/plugins", operation_id="list_aif_plugins")
async def list_aif_plugins(gateway: GatewayProxyDep) -> dict[str, Any]:
    payload = await _proxy_gateway_json(gateway, method="GET", path="/v1/store/aif/plugins")
    return payload if isinstance(payload, dict) else {"items": []}


@router.get("/community/skills", operation_id="list_community_skills")
async def list_community_skills(
    q: str = "",
    limit: int = 50,
    page: int = 0,
) -> dict[str, Any]:
    """Skills from skills.sh: its all-time ranking, or search results for ``q``."""
    return await public_catalogs.list_skills(q=q, page=max(0, page), limit=max(1, min(limit, 200)))


@router.get("/community/mcp-servers", operation_id="list_community_mcp_servers")
async def list_community_mcp_servers(
    q: str = "",
    limit: int = 50,
    cursor: str | None = None,
) -> dict[str, Any]:
    """MCP servers from the Official MCP Registry, with install recipes."""
    return await public_catalogs.list_mcp_servers(q=q, cursor=cursor, limit=max(1, min(limit, 100)))


@router.post("/refresh", operation_id="refresh_store_catalogs")
async def refresh_store_catalogs(
    settings: SettingsDep,
    gateway: GatewayProxyDep,
) -> dict[str, Any]:
    # The next Store read goes back to skills.sh and the MCP Registry.
    public_catalogs.clear_cache()
    result: dict[str, Any] = {"ok": True}
    templates: dict[str, Any] = {"refreshed": False, "stale": False, "warning": None}
    try:
        refreshed_templates = await refresh_exploration_workspace_template_cache(
            gateway,
            settings,
        )
        templates = {
            "refreshed": not refreshed_templates.stale,
            "stale": refreshed_templates.stale,
            "warning": refreshed_templates.warning,
            "fetched_at": refreshed_templates.fetched_at,
            "cached_items": len(refreshed_templates.items),
        }
    except Exception as exc:
        templates = {"refreshed": False, "stale": True, "warning": str(exc)}
    result["workspace_templates"] = templates
    return result


@router.post("/downloads", operation_id="record_store_download")
async def record_store_download(
    gateway: GatewayProxyDep,
    body: dict[str, Any],
) -> dict[str, Any]:
    payload = await _proxy_gateway_json(
        gateway,
        method="POST",
        path="/v1/store/downloads",
        json_body=body,
    )
    return payload if isinstance(payload, dict) else {}


@router.post("/ratings", operation_id="rate_store_item")
async def rate_store_item(
    gateway: GatewayProxyDep,
    body: dict[str, Any],
) -> dict[str, Any]:
    payload = await _proxy_gateway_json(
        gateway,
        method="POST",
        path="/v1/store/ratings",
        json_body=body,
    )
    return payload if isinstance(payload, dict) else {}


@router.get("/ratings", operation_id="get_store_item_rating")
async def get_store_item_rating(
    gateway: GatewayProxyDep,
    resource_type: str,
    resource_id: str,
) -> dict[str, Any]:
    path = _build_path(
        "/v1/store/ratings",
        {"resource_type": resource_type, "resource_id": resource_id},
    )
    payload = await _proxy_gateway_json(gateway, method="GET", path=path)
    return payload if isinstance(payload, dict) else {}


@router.get("/workspace-templates/exploration", operation_id="list_exploration_workspace_templates")
async def list_exploration_workspace_templates(gateway: GatewayProxyDep) -> dict[str, Any]:
    payload = await _proxy_gateway_json(
        gateway,
        method="GET",
        path="/v1/store/workspace-templates/exploration",
    )
    return payload if isinstance(payload, dict) else {"items": []}


@router.get(
    "/workspace-templates/exploration/{category}",
    operation_id="get_exploration_workspace_template",
)
async def get_exploration_workspace_template(
    gateway: GatewayProxyDep,
    category: str,
) -> dict[str, Any]:
    path = f"/v1/store/workspace-templates/exploration/{quote(category, safe='')}"
    payload = await _proxy_gateway_json(gateway, method="GET", path=path)
    return payload if isinstance(payload, dict) else {}


@router.get("/mcp-servers/{server_id}/tools", operation_id="list_mcp_server_tools")
async def list_mcp_server_tools(gateway: GatewayProxyDep, server_id: str) -> list[dict[str, Any]]:
    payload = await _proxy_gateway_json(
        gateway,
        method="GET",
        path=f"/v1/store/mcp-servers/{server_id}/tools",
    )
    return payload if isinstance(payload, list) else []


@router.post("/composer/resolve", operation_id="resolve_composer_preferences")
async def resolve_composer_preferences(
    gateway: GatewayProxyDep,
    llm_registry: LlmRegistryDep,
    auth: AuthFacadeDep,
    body: ComposerPreferences,
) -> dict[str, Any]:
    if body.harness_id != "cairnly":
        return {
            "composer_preferences": body.model_dump(mode="python"),
            "default_llm_id": None,
            "default_llm": None,
            "selected_llm_id": None,
            "selected_llm": None,
            "extra_tool_servers": [],
            "enabled_mcp_servers": [],
            "effective_model_name": None,
            "request_params": {},
        }
    try:
        payload = await _proxy_gateway_json(
            gateway,
            method="POST",
            path="/v1/store/composer/resolve",
            # An external harness's own settings mean nothing to the store.
            json_body=body.model_dump(mode="python", exclude={"harness_options"}),
        )
        if isinstance(payload, dict):
            return payload
    except Exception as exc:
        logger.warning(
            "Marketplace composer resolution unavailable; using local fallback",
            error=str(exc),
        )

    try:
        llms = await llm_registry.list_models(incognito=body.incognito)
    except Exception:
        llms = []
    selected_llm = next(
        (llm for llm in llms if llm.get("llm_id") == body.llm_id),
        None,
    )

    try:
        authenticated_user = await auth.get_authenticated_user()
    except Exception:
        authenticated_user = None
    disabled_server_ids = set(body.disabled_mcp_server_ids)
    runtime_defaults = enabled_runtime_default_mcp_metadata(
        authenticated_cairnly_user=authenticated_user,
        disabled_server_ids=disabled_server_ids,
    )
    selected_extra = [
        {"server_id": server_id, "display_name": server_id}
        for server_id in body.extra_tool_server_ids
        if server_id not in disabled_server_ids
    ]
    enabled_mcp_servers: list[dict[str, Any]] = []
    seen_server_ids: set[str] = set()
    for server in [*runtime_defaults, *selected_extra]:
        server_id = server.get("server_id")
        if not isinstance(server_id, str) or server_id in seen_server_ids:
            continue
        seen_server_ids.add(server_id)
        enabled_mcp_servers.append(server)

    request_params: dict[str, Any] = {}
    if body.llm_id:
        request_params["llm_id"] = body.llm_id
    if body.extra_tool_server_ids:
        request_params["extra_tool_server_ids"] = list(body.extra_tool_server_ids)
    return {
        "composer_preferences": body.model_dump(mode="python"),
        "default_llm_id": None,
        "default_llm": None,
        "selected_llm_id": body.llm_id,
        "selected_llm": selected_llm,
        "extra_tool_servers": selected_extra,
        "enabled_mcp_servers": enabled_mcp_servers,
        "effective_model_name": (
            selected_llm.get("model_name")
            if isinstance(selected_llm, dict)
            and isinstance(selected_llm.get("model_name"), str)
            else body.llm_id
        ),
        "request_params": request_params,
        "warning": "Marketplace unavailable; using local composer selections.",
    }
