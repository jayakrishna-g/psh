from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from local_runtime.marketplace import http_router as marketplace_router
from local_runtime.workspace_templates.cache import WorkspaceTemplateCache
from local_runtime.workspace_templates.schema import (
    WorkspaceTemplateLocation,
    WorkspaceTemplateMetadata,
)


class _Gateway:
    def __init__(self, payload):
        self.payload = payload
        self.calls: list[dict[str, object]] = []

    async def request_json(self, *, method, path, gateway_url=None, json_body=None):
        self.calls.append(
            {
                "method": method,
                "path": path,
                "gateway_url": gateway_url,
                "json_body": json_body,
            }
        )
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload


class _LlmRegistry:
    def __init__(self, models=None):
        self.models = models or []
        self.incognito_values: list[bool] = []

    async def list_models(self, *, incognito: bool = False):
        self.incognito_values.append(incognito)
        return self.models


class _Auth:
    def __init__(self, user=None):
        self.user = user

    async def get_authenticated_user(self):
        return self.user


def test_build_path_filters_none_and_serializes_bools() -> None:
    assert marketplace_router._build_path(
        "/v1/store/mcp-servers",
        {"include_inactive": True, "unused": None},
    ) == "/v1/store/mcp-servers?include_inactive=true"


@pytest.mark.asyncio
async def test_store_gateway_errors_are_http_400() -> None:
    with pytest.raises(HTTPException) as exc:
        await marketplace_router._proxy_gateway_json(
            _Gateway(RuntimeError("gateway down")),
            method="GET",
            path="/v1/store/llms",
        )

    assert exc.value.status_code == 400
    assert exc.value.detail == "gateway down"


@pytest.mark.asyncio
async def test_store_mcp_server_tools_returns_list_payload_only() -> None:
    assert await marketplace_router.list_mcp_server_tools(
        _Gateway([{"name": "search"}]),
        "server-1",
    ) == [{"name": "search"}]

    assert await marketplace_router.list_mcp_server_tools(
        _Gateway({"items": [{"name": "search"}]}),
        "server-1",
    ) == []


@pytest.mark.asyncio
async def test_store_workspace_template_metadata_proxy() -> None:
    gateway = _Gateway(
        {
            "category": "presentation",
            "version": "1.0.0",
            "location": {"type": "gitlab"},
        }
    )

    assert await marketplace_router.get_exploration_workspace_template(
        gateway,
        "presentation",
    ) == {
        "category": "presentation",
        "version": "1.0.0",
        "location": {"type": "gitlab"},
    }

    assert gateway.calls == [
        {
            "method": "GET",
            "path": "/v1/store/workspace-templates/exploration/presentation",
            "gateway_url": None,
            "json_body": None,
        }
    ]


@pytest.mark.asyncio
async def test_store_refresh_warms_workspace_template_cache(
    tmp_path,
    monkeypatch,
) -> None:
    template_root = tmp_path / "writing"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Writing", encoding="utf-8")
    metadata = WorkspaceTemplateMetadata(
        category="writing",
        display_name="Writing",
        description="Write documents.",
        version="1.0.0",
        location=WorkspaceTemplateLocation(type="file", path=str(template_root)),
    )
    gateway = _Gateway({"items": [metadata.model_dump(mode="json")]})
    settings = SimpleNamespace(
        gitlab_pat="",
        resolved_data_dir=tmp_path / "runtime-data",
    )

    result = await marketplace_router.refresh_store_catalogs(settings, gateway)

    assert result["ok"] is True
    templates = result["workspace_templates"]
    assert templates["refreshed"] is True
    assert templates["stale"] is False
    assert templates["warning"] is None
    assert isinstance(templates["fetched_at"], float)
    assert templates["cached_items"] == 2
    assert WorkspaceTemplateCache(settings.resolved_data_dir).has_snapshot(metadata)
    # skills.sh and the MCP Registry are read directly; only templates use the gateway.
    assert [call["path"] for call in gateway.calls] == ["/v1/store/workspace-templates/exploration"]


@pytest.mark.asyncio
async def test_aif_routes_are_marketplace_http_proxies() -> None:
    gateway = _Gateway({"items": [{"id": "skill-1"}]})

    assert await marketplace_router.list_aif_skills(gateway) == {"items": [{"id": "skill-1"}]}
    assert await marketplace_router.list_aif_plugins(gateway) == {"items": [{"id": "skill-1"}]}

    assert [call["path"] for call in gateway.calls] == ["/v1/store/aif/skills", "/v1/store/aif/plugins"]


@pytest.mark.asyncio
async def test_community_routes_clamp_paging_before_reading_the_public_catalogs(monkeypatch) -> None:
    calls: list[tuple[str, dict]] = []

    async def list_skills(**kwargs):
        calls.append(("skills", kwargs))
        return {"items": []}

    async def list_mcp_servers(**kwargs):
        calls.append(("mcp", kwargs))
        return {"items": []}

    monkeypatch.setattr(marketplace_router.public_catalogs, "list_skills", list_skills)
    monkeypatch.setattr(marketplace_router.public_catalogs, "list_mcp_servers", list_mcp_servers)

    await marketplace_router.list_community_skills(q="pdf", limit=250, page=-1)
    await marketplace_router.list_community_mcp_servers(q="calendar", limit=250, cursor="next:1")

    assert calls == [
        ("skills", {"q": "pdf", "page": 0, "limit": 200}),
        ("mcp", {"q": "calendar", "cursor": "next:1", "limit": 100}),
    ]


@pytest.mark.asyncio
async def test_unified_skill_catalog_and_install_resolution_are_marketplace_proxies() -> None:
    payload = {"items": [{"catalog_id": "aif:skill-1"}]}
    gateway = _Gateway(payload)

    assert await marketplace_router.list_catalog_skills(
        gateway,
        store_type="community",
        q="code review",
        limit=250,
        page=-1,
    ) == payload
    assert await marketplace_router.resolve_skill_install(
        gateway,
        {"source": "aif", "item_id": "skill-1"},
    ) == payload

    assert gateway.calls == [
        {
            "method": "GET",
            "path": (
                "/v1/store/skills/catalog?store_type=community&q=code+review"
                "&limit=200&page=0"
                "&supported_install_types=upstream_pinned&supported_install_types=marketplace_archive"
            ),
            "gateway_url": None,
            "json_body": None,
        },
        {
            "method": "POST",
            "path": "/v1/store/skills/resolve-install",
            "gateway_url": None,
            "json_body": {"source": "aif", "item_id": "skill-1"},
        },
    ]


@pytest.mark.asyncio
async def test_skill_listings_ask_for_uploaded_skills_this_runtime_installs() -> None:
    """Uploaded skills install only as our archive copy; the Marketplace lists
    them only to runtimes that say they install ``marketplace_archive``."""
    gateway = _Gateway([{"skill_id": "uploads/skill-submit"}])

    assert await marketplace_router.list_skills(gateway) == [{"skill_id": "uploads/skill-submit"}]
    await marketplace_router.list_catalog_skills(gateway, store_type="in_house", q="")

    install_types = "supported_install_types=upstream_pinned&supported_install_types=marketplace_archive"
    assert [call["path"] for call in gateway.calls] == [
        f"/v1/store/skills?{install_types}",
        f"/v1/store/skills/catalog?store_type=in_house&q=&limit=50&page=0&{install_types}",
    ]
    assert "marketplace_archive" in marketplace_router.SUPPORTED_INSTALL_TYPES


@pytest.mark.asyncio
async def test_composer_and_metrics_are_marketplace_http_proxies() -> None:
    resolved = {"selected_llm_id": "llm-a", "enabled_mcp_servers": []}
    gateway = _Gateway(resolved)
    body = marketplace_router.ComposerPreferences(
        mode="edit",
        llm_id="llm-a",
        incognito=True,
        extra_tool_server_ids=["docs"],
    )

    assert await marketplace_router.resolve_composer_preferences(
        gateway,
        _LlmRegistry(),
        _Auth(),
        body,
    ) == resolved
    assert await marketplace_router.record_store_download(
        gateway,
        {"resource_type": "skill", "resource_id": "skill-a"},
    ) == resolved
    assert await marketplace_router.rate_store_item(
        gateway,
        {"resource_type": "skill", "resource_id": "skill-a", "rating": 5},
    ) == resolved
    assert await marketplace_router.get_store_item_rating(
        gateway,
        "skill",
        "skill-a",
    ) == resolved

    assert gateway.calls == [
        {
            "method": "POST",
            "path": "/v1/store/composer/resolve",
            "gateway_url": None,
            "json_body": body.model_dump(mode="python"),
        },
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {"resource_type": "skill", "resource_id": "skill-a"},
        },
        {
            "method": "POST",
            "path": "/v1/store/ratings",
            "gateway_url": None,
            "json_body": {"resource_type": "skill", "resource_id": "skill-a", "rating": 5},
        },
        {
            "method": "GET",
            "path": "/v1/store/ratings?resource_type=skill&resource_id=skill-a",
            "gateway_url": None,
            "json_body": None,
        },
    ]


@pytest.mark.asyncio
async def test_composer_resolution_uses_local_selections_when_marketplace_is_offline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gateway = _Gateway(RuntimeError("gateway unavailable"))
    registry = _LlmRegistry(
        [{"llm_id": "local-model", "model_name": "local/model"}]
    )
    auth = _Auth({"id": "user-1"})
    monkeypatch.setattr(
        marketplace_router,
        "enabled_runtime_default_mcp_metadata",
        lambda **_kwargs: [
            {
                "server_id": "runtime-default",
                "display_name": "Runtime Default",
                "enabled": True,
            }
        ],
    )
    body = marketplace_router.ComposerPreferences(
        mode="edit",
        llm_id="local-model",
        incognito=True,
        extra_tool_server_ids=["workspace-tools", "disabled-tools"],
        disabled_mcp_server_ids=["disabled-tools"],
    )

    result = await marketplace_router.resolve_composer_preferences(
        gateway,
        registry,
        auth,
        body,
    )

    assert result["selected_llm_id"] == "local-model"
    assert result["selected_llm"] == {
        "llm_id": "local-model",
        "model_name": "local/model",
    }
    assert result["effective_model_name"] == "local/model"
    assert [item["server_id"] for item in result["enabled_mcp_servers"]] == [
        "runtime-default",
        "workspace-tools",
    ]
    assert result["warning"] == (
        "Marketplace unavailable; using local composer selections."
    )
    assert registry.incognito_values == [True]
