from __future__ import annotations

from typing import Any

import httpx2
import pytest

from cairnly_sdk.marketplace import Marketplacer


@pytest.mark.asyncio
async def test_admin_list_skills_uses_internal_admin_catalog_endpoint() -> None:
    seen_paths: list[str] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen_paths.append(request.url.path)
        return httpx2.Response(
            200,
            json=[
                {
                    "skill_id": "web-search",
                    "catalog_source": "json",
                    "admin_editable": False,
                },
            ],
        )

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_skills() == [
        {
            "skill_id": "web-search",
            "catalog_source": "json",
            "admin_editable": False,
        },
    ]
    assert seen_paths == ["/internal/admin/catalog/skills"]
    await client.close()


@pytest.mark.asyncio
async def test_admin_skill_template_and_metric_methods_use_marketplace_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.method == "GET" and request.url.path.endswith("/skills"):
            return httpx2.Response(200, json=[{"skill_id": "web-search"}])
        if request.method == "GET" and request.url.path.endswith("/workspace-templates"):
            return httpx2.Response(200, json=[{"template_id": "general"}])
        return httpx2.Response(200, json={"ok": True})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_skills() == [{"skill_id": "web-search"}]
    assert await client.admin_get_skill("web-search") == (200, {"ok": True})
    assert await client.admin_create_skill({"display_name": "Web Search"}, actor_email="admin@example.com") == (
        200,
        {"ok": True},
    )
    assert await client.admin_update_skill(
        "web-search",
        {"description": "Updated"},
        actor_email="admin@example.com",
    ) == (200, {"ok": True})
    assert await client.admin_delete_skill("web-search", actor_email="admin@example.com") == (204, None)
    assert await client.admin_list_workspace_templates() == [{"template_id": "general"}]
    assert await client.admin_create_workspace_template(
        {"category": "general"},
        actor_email="admin@example.com",
    ) == (200, {"ok": True})
    assert await client.admin_update_workspace_template(
        "general",
        {"description": "Updated"},
        actor_email="admin@example.com",
    ) == (200, {"ok": True})
    assert await client.admin_delete_workspace_template("general", actor_email="admin@example.com") == (204, None)
    assert await client.record_catalog_download({"resource_type": "skill", "resource_id": "web-search"}) == (
        200,
        {"ok": True},
    )
    assert await client.rate_catalog_item({"resource_type": "skill", "resource_id": "web-search", "rating": 5}) == (
        200,
        {"ok": True},
    )

    assert seen == [
        ("GET", "/internal/admin/catalog/skills", {}),
        ("GET", "/internal/admin/catalog/skills/web-search", {}),
        ("POST", "/internal/admin/catalog/skills", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/skills/web-search", {"actor_email": "admin@example.com"}),
        ("DELETE", "/internal/admin/catalog/skills/web-search", {"actor_email": "admin@example.com"}),
        ("GET", "/internal/admin/catalog/workspace-templates", {}),
        ("POST", "/internal/admin/catalog/workspace-templates", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/workspace-templates/general", {"actor_email": "admin@example.com"}),
        ("DELETE", "/internal/admin/catalog/workspace-templates/general", {"actor_email": "admin@example.com"}),
        ("POST", "/catalog/downloads", {}),
        ("POST", "/catalog/ratings", {}),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_model_methods_use_internal_admin_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx2.Response(200, json=[{"llm_id": "gpt-test"}])
        return httpx2.Response(200, json={"llm_id": "gpt-test"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_models() == [{"llm_id": "gpt-test"}]
    assert await client.admin_get_model("gpt-test") == (200, {"llm_id": "gpt-test"})
    assert await client.admin_create_model({"display_name": "GPT"}, actor_email="admin@example.com") == (
        200,
        {"llm_id": "gpt-test"},
    )
    assert await client.admin_update_model("gpt-test", {"display_name": "GPT"}, actor_email="admin@example.com") == (
        200,
        {"llm_id": "gpt-test"},
    )
    assert await client.admin_toggle_model_visibility(
        "gpt-test",
        {"visibility": "public"},
        actor_email="admin@example.com",
    ) == (200, {"llm_id": "gpt-test"})
    assert await client.admin_delete_model("gpt-test", actor_email="admin@example.com") == (204, None)

    assert seen == [
        ("GET", "/internal/admin/catalog/models", {}),
        ("GET", "/internal/admin/catalog/models/gpt-test", {}),
        ("POST", "/internal/admin/catalog/models", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/models/gpt-test", {"actor_email": "admin@example.com"}),
        ("POST", "/internal/admin/catalog/models/gpt-test/toggle", {"actor_email": "admin@example.com"}),
        ("DELETE", "/internal/admin/catalog/models/gpt-test", {"actor_email": "admin@example.com"}),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_incognito_model_methods_use_separate_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.url.path == "/catalog/llm/incognito-models":
            return httpx2.Response(200, json={"version": 3, "data": [{"id": "kimi"}]})
        if request.method == "GET" and request.url.path.endswith("/incognito-models"):
            return httpx2.Response(200, json=[{"llm_id": "kimi"}])
        return httpx2.Response(200, json={"llm_id": "kimi"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.get_incognito_llm_catalog() == {
        "version": 3,
        "data": [{"id": "kimi"}],
    }
    assert await client.admin_list_incognito_models() == [{"llm_id": "kimi"}]
    assert await client.admin_get_incognito_model("kimi") == (
        200,
        {"llm_id": "kimi"},
    )
    assert await client.admin_create_incognito_model(
        {"display_name": "Kimi"},
        actor_email="admin@example.com",
    ) == (200, {"llm_id": "kimi"})
    assert await client.admin_update_incognito_model(
        "kimi",
        {"display_name": "Kimi"},
        actor_email="admin@example.com",
    ) == (200, {"llm_id": "kimi"})
    assert await client.admin_toggle_incognito_model(
        "kimi",
        {"enabled": False},
        actor_email="admin@example.com",
    ) == (200, {"llm_id": "kimi"})
    assert await client.admin_delete_incognito_model(
        "kimi",
        actor_email="admin@example.com",
    ) == (204, None)
    assert await client.admin_restore_incognito_model(
        "kimi",
        actor_email="admin@example.com",
    ) == (200, {"llm_id": "kimi"})

    assert seen == [
        ("GET", "/catalog/llm/incognito-models", {}),
        ("GET", "/internal/admin/catalog/incognito-models", {}),
        ("GET", "/internal/admin/catalog/incognito-models/kimi", {}),
        ("POST", "/internal/admin/catalog/incognito-models", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/incognito-models/kimi", {"actor_email": "admin@example.com"}),
        (
            "POST",
            "/internal/admin/catalog/incognito-models/kimi/toggle",
            {"actor_email": "admin@example.com"},
        ),
        ("DELETE", "/internal/admin/catalog/incognito-models/kimi", {"actor_email": "admin@example.com"}),
        (
            "POST",
            "/internal/admin/catalog/incognito-models/kimi/restore",
            {"actor_email": "admin@example.com"},
        ),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_desktop_update_source_methods_use_internal_admin_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.method == "GET":
            return httpx2.Response(200, json=[{"source_id": "nexus"}])
        return httpx2.Response(200, json={"source_id": "nexus"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_desktop_update_sources() == [{"source_id": "nexus"}]
    assert await client.admin_list_desktop_update_source_templates() == [{"source_id": "nexus"}]
    assert await client.admin_create_desktop_update_source(
        {"display_name": "Nexus"},
        actor_email="admin@example.com",
    ) == (200, {"source_id": "nexus"})
    assert await client.admin_update_desktop_update_source(
        "nexus",
        {"stable_path": "cairnly/latest"},
        actor_email="admin@example.com",
    ) == (200, {"source_id": "nexus"})
    assert await client.admin_list_desktop_update_builds("nexus", "stable") == [{"source_id": "nexus"}]
    assert await client.admin_activate_desktop_update_build(
        "nexus",
        "stable",
        "stable-26.612.0",
        actor_email="admin@example.com",
    ) == (
        200,
        {"source_id": "nexus"},
    )

    assert seen == [
        ("GET", "/internal/admin/catalog/desktop-update-sources", {}),
        ("GET", "/internal/admin/catalog/desktop-update-source-templates", {}),
        ("POST", "/internal/admin/catalog/desktop-update-sources", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/desktop-update-sources/nexus", {"actor_email": "admin@example.com"}),
        ("GET", "/internal/admin/catalog/desktop-update-sources/nexus/builds", {"channel": "stable"}),
        (
            "POST",
            "/internal/admin/catalog/desktop-update-sources/nexus/builds/stable/stable-26.612.0/activate",
            {"actor_email": "admin@example.com"},
        ),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_secret_methods_use_internal_admin_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str], str | None]] = []

    async def headers_provider() -> dict[str, str]:
        return {"x-test-admin-auth": "present"}

    def handler(request: httpx2.Request) -> httpx2.Response:
        auth_header = request.headers.get("x-test-admin-auth")
        seen.append((request.method, request.url.path, dict(request.url.params), auth_header))
        if auth_header != "present":
            return httpx2.Response(401, json={"detail": "Unauthorized"})
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.method == "GET":
            return httpx2.Response(200, json={"values": {"gitlab_update_token": "secret-token"}})
        return httpx2.Response(200, json={"values": {"gitlab_update_token": "secret-token"}})

    client = Marketplacer("http://marketplace.local", headers_provider=headers_provider)
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_secrets() == {"values": {"gitlab_update_token": "secret-token"}}
    assert await client.admin_upsert_secret(
        {"values": {"gitlab_update_token": "secret-token"}},
        actor_email="admin@example.com",
    ) == (200, {"values": {"gitlab_update_token": "secret-token"}})
    assert await client.admin_delete_secret(
        actor_email="admin@example.com",
    ) == (204, None)

    assert seen == [
        ("GET", "/internal/admin/catalog/secrets", {}, "present"),
        ("PUT", "/internal/admin/catalog/secrets", {"actor_email": "admin@example.com"}, "present"),
        ("DELETE", "/internal/admin/catalog/secrets", {"actor_email": "admin@example.com"}, "present"),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_tool_list_failures_are_not_silently_empty() -> None:
    def handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(500, json={"detail": "boom"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    with pytest.raises(RuntimeError, match="Marketplace admin list request failed"):
        await client.admin_list_tools()

    await client.close()


@pytest.mark.asyncio
async def test_admin_summary_audit_trash_and_restore_use_internal_admin_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.url.path.endswith("/summary"):
            return httpx2.Response(200, json={"tools": {"total": 1}})
        if request.url.path.endswith("/audit-events"):
            return httpx2.Response(200, json=[{"resource_id": "tool-1"}])
        if request.url.path.endswith("/trash"):
            return httpx2.Response(200, json={"tools": [], "models": []})
        return httpx2.Response(200, json={"restored": True})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_catalog_summary() == {"tools": {"total": 1}}
    assert await client.admin_list_audit_events(limit=25) == [{"resource_id": "tool-1"}]
    assert await client.admin_list_trash() == {"tools": [], "models": []}
    assert await client.admin_restore_tool("docs-tool", actor_email="admin@example.com") == (200, {"restored": True})
    assert await client.admin_restore_skill("web-search", actor_email="admin@example.com") == (200, {"restored": True})
    assert await client.admin_restore_workspace_template(
        "general",
        actor_email="admin@example.com",
    ) == (200, {"restored": True})
    assert await client.admin_restore_model("gpt-test", actor_email="admin@example.com") == (200, {"restored": True})

    assert seen == [
        ("GET", "/internal/admin/catalog/summary", {}),
        ("GET", "/internal/admin/catalog/audit-events", {"limit": "25"}),
        ("GET", "/internal/admin/catalog/trash", {}),
        ("POST", "/internal/admin/catalog/tools/docs-tool/restore", {"actor_email": "admin@example.com"}),
        ("POST", "/internal/admin/catalog/skills/web-search/restore", {"actor_email": "admin@example.com"}),
        (
            "POST",
            "/internal/admin/catalog/workspace-templates/general/restore",
            {"actor_email": "admin@example.com"},
        ),
        ("POST", "/internal/admin/catalog/models/gpt-test/restore", {"actor_email": "admin@example.com"}),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_tool_methods_use_internal_admin_catalog_endpoints() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.method, request.url.path, dict(request.url.params)))
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.method == "GET" and request.url.path.endswith("/tools"):
            return httpx2.Response(200, json=[{"server_id": "docs-tool"}])
        if request.method == "GET" and request.url.path.endswith("/mcp-servers"):
            return httpx2.Response(200, json=[{"server_id": "docs-tool"}])
        return httpx2.Response(200, json={"server_id": "docs-tool"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    assert await client.admin_list_tools() == [{"server_id": "docs-tool"}]
    assert await client.admin_list_mcp_servers() == [{"server_id": "docs-tool"}]
    assert await client.admin_get_tool("docs-tool") == (200, {"server_id": "docs-tool"})
    assert await client.admin_get_tool_dependencies("docs-tool") == (200, {"server_id": "docs-tool"})
    assert await client.admin_create_tool({"display_name": "Docs"}, actor_email="admin@example.com") == (
        200,
        {"server_id": "docs-tool"},
    )
    assert await client.admin_update_tool("docs-tool", {"display_name": "Docs"}, actor_email="admin@example.com") == (
        200,
        {"server_id": "docs-tool"},
    )
    assert await client.admin_toggle_tool_listing(
        "docs-tool",
        {"listed_in_store": True},
        actor_email="admin@example.com",
    ) == (200, {"server_id": "docs-tool"})
    assert await client.admin_update_mcp_url(
        "docs-tool",
        {"endpoint_url": "https://example.test/mcp"},
        actor_email="admin@example.com",
    ) == (200, {"server_id": "docs-tool"})
    assert await client.admin_delete_tool("docs-tool", actor_email="admin@example.com") == (204, None)

    assert seen == [
        ("GET", "/internal/admin/catalog/tools", {}),
        ("GET", "/internal/admin/catalog/mcp-servers", {}),
        ("GET", "/internal/admin/catalog/tools/docs-tool", {}),
        ("GET", "/internal/admin/catalog/tools/docs-tool/dependencies", {}),
        ("POST", "/internal/admin/catalog/tools", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/tools/docs-tool", {"actor_email": "admin@example.com"}),
        ("POST", "/internal/admin/catalog/tools/docs-tool/toggle", {"actor_email": "admin@example.com"}),
        ("PUT", "/internal/admin/catalog/mcp-servers/docs-tool/url", {"actor_email": "admin@example.com"}),
        ("DELETE", "/internal/admin/catalog/tools/docs-tool", {"actor_email": "admin@example.com"}),
    ]
    await client.close()


@pytest.mark.asyncio
async def test_admin_verified_community_methods_use_internal_admin_catalog_endpoints() -> None:
    import json

    seen: list[tuple[str, bytes, Any]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, request.url.raw_path, body))
        return httpx2.Response(200, json={"group_visible": True, "publishers": []})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local",
        transport=httpx2.MockTransport(handler),
    )

    expected = (200, {"group_visible": True, "publishers": []})
    assert await client.admin_get_verified_community() == expected
    assert await client.admin_set_verified_group(False, actor_email="admin@example.com") == expected
    assert (
        await client.admin_set_verified_publisher(
            "microsoft/azure-skills",
            True,
            actor_email="admin@example.com",
        )
        == expected
    )
    assert (
        await client.admin_set_verified_skill(
            "microsoft/azure-skills/azure-ai",
            None,
            actor_email="admin@example.com",
        )
        == expected
    )
    assert (
        await client.admin_set_verified_skill(
            "microsoft/azure-skills/azure-ai",
            False,
            actor_email="admin@example.com",
        )
        == expected
    )

    assert seen == [
        ("GET", b"/internal/admin/catalog/verified-community", None),
        (
            "PUT",
            b"/internal/admin/catalog/verified-community/group?actor_email=admin%40example.com",
            {"visible": False},
        ),
        (
            "PUT",
            b"/internal/admin/catalog/verified-community/publishers/microsoft%2Fazure-skills"
            b"?actor_email=admin%40example.com",
            {"hidden": True},
        ),
        (
            "PUT",
            b"/internal/admin/catalog/verified-community/skills/microsoft%2Fazure-skills%2Fazure-ai"
            b"?actor_email=admin%40example.com",
            {"hidden": None},
        ),
        (
            "PUT",
            b"/internal/admin/catalog/verified-community/skills/microsoft%2Fazure-skills%2Fazure-ai"
            b"?actor_email=admin%40example.com",
            {"hidden": False},
        ),
    ]
    await client.close()
