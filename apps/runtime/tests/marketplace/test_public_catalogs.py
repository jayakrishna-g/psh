from __future__ import annotations

import httpx2
import pytest
from fastapi import HTTPException
from local_runtime.marketplace import public_catalogs


class _Upstream:
    """Answers skills.sh and MCP Registry requests from canned payloads."""

    def __init__(self, routes: dict[str, httpx2.Response]) -> None:
        self.routes = routes
        self.requests: list[httpx2.Request] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> _Upstream:
        def handler(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(request)
            response = self.routes.get(f"{request.url.host}{request.url.path}")
            if response is None:
                raise AssertionError(f"unexpected request: {request.url}")
            return response

        monkeypatch.setattr(
            public_catalogs,
            "make_http_client",
            lambda **kwargs: httpx2.AsyncClient(transport=httpx2.MockTransport(handler), **kwargs),
        )
        return self


@pytest.fixture(autouse=True)
def _fresh_cache():
    public_catalogs.clear_cache()
    yield
    public_catalogs.clear_cache()


@pytest.mark.asyncio
async def test_browsing_lists_the_skills_sh_ranking_as_installable_github_skills(monkeypatch) -> None:
    upstream = _Upstream(
        {
            "skills.sh/api/skills/all-time/0": httpx2.Response(
                200,
                json={
                    "skills": [
                        {
                            "source": "anthropics/skills",
                            "skillId": "pdf",
                            "name": "pdf",
                            "installs": 900,
                            "isOfficial": True,
                        },
                        {"source": "example.sh", "skillId": "helper", "name": "helper", "installs": 3},
                        {"source": "", "skillId": "broken"},
                    ],
                    "total": 2,
                    "hasMore": True,
                    "page": 0,
                },
            ),
        }
    ).install(monkeypatch)

    page = await public_catalogs.list_skills(q="", page=0, limit=50)

    assert page["has_more"] is True and page["total"] == 2 and page["page"] == 0
    pdf, helper = page["items"]
    assert pdf == {
        "catalog_id": "skills.sh:anthropics/skills/pdf",
        "skill_id": "anthropics/skills/pdf",
        "item_id": "anthropics/skills/pdf",
        "display_name": "pdf",
        "author": "anthropics",
        "install_source": "community",
        "store_type": "community",
        "installs": 900,
        "verified": True,
        "url": "https://skills.sh/anthropics/skills/pdf",
        "installUrl": "https://github.com/anthropics/skills",
        "sourceType": "github",
    }
    # Not a GitHub repository: listed, with no GitHub link.
    assert helper["installUrl"] is None and helper["verified"] is False
    assert [str(request.url) for request in upstream.requests] == ["https://skills.sh/api/skills/all-time/0"]


@pytest.mark.asyncio
async def test_searching_uses_skills_sh_search_and_has_no_further_pages(monkeypatch) -> None:
    upstream = _Upstream(
        {
            "skills.sh/api/search": httpx2.Response(
                200,
                json={
                    "skills": [{"id": "a/b/pdf", "source": "a/b", "skillId": "pdf", "name": "pdf", "installs": 5}],
                    "count": 1,
                },
            ),
        }
    ).install(monkeypatch)

    page = await public_catalogs.list_skills(q=" pdf ", page=3, limit=50)

    assert [item["item_id"] for item in page["items"]] == ["a/b/pdf"]
    assert page["has_more"] is False and page["page"] == 0
    assert dict(upstream.requests[0].url.params) == {"q": "pdf", "limit": "50"}


@pytest.mark.asyncio
async def test_a_one_letter_search_is_answered_without_asking_skills_sh(monkeypatch) -> None:
    upstream = _Upstream({}).install(monkeypatch)

    page = await public_catalogs.list_skills(q="p", page=0, limit=50)

    assert page["items"] == [] and page["has_more"] is False
    assert upstream.requests == []


@pytest.mark.asyncio
async def test_repeat_reads_come_from_the_cache_until_it_is_cleared(monkeypatch) -> None:
    upstream = _Upstream(
        {
            "skills.sh/api/skills/all-time/0": httpx2.Response(200, json={"skills": [], "hasMore": False}),
        }
    ).install(monkeypatch)

    await public_catalogs.list_skills(q="", page=0, limit=50)
    await public_catalogs.list_skills(q="", page=0, limit=50)
    assert len(upstream.requests) == 1

    public_catalogs.clear_cache()
    await public_catalogs.list_skills(q="", page=0, limit=50)
    assert len(upstream.requests) == 2


@pytest.mark.asyncio
async def test_rate_limits_and_failures_surface_as_http_errors(monkeypatch) -> None:
    _Upstream(
        {
            "skills.sh/api/skills/all-time/0": httpx2.Response(429, headers={"Retry-After": "30"}),
            "registry.modelcontextprotocol.io/v0.1/servers": httpx2.Response(500),
        }
    ).install(monkeypatch)

    with pytest.raises(HTTPException) as limited:
        await public_catalogs.list_skills(q="", page=0, limit=50)
    with pytest.raises(HTTPException) as failed:
        await public_catalogs.list_mcp_servers(q="", cursor=None, limit=50)

    assert limited.value.status_code == 429 and "30s" in limited.value.detail
    assert failed.value.status_code == 502


@pytest.mark.asyncio
async def test_registry_pages_carry_install_recipes_and_the_next_cursor(monkeypatch) -> None:
    upstream = _Upstream(
        {
            "registry.modelcontextprotocol.io/v0.1/servers": httpx2.Response(
                200,
                json={
                    "servers": [
                        {
                            "server": {
                                "name": "io.github.acme/files",
                                "description": "Read and write files.",
                                "version": "1.2.0",
                                "repository": {"url": "https://github.com/acme/files-mcp"},
                                "packages": [
                                    {
                                        "registryType": "npm",
                                        "identifier": "@acme/files-mcp",
                                        "version": "1.2.0",
                                        "transport": {"type": "stdio"},
                                        "environmentVariables": [
                                            {"name": "FILES_ROOT", "description": "Root folder", "isRequired": True},
                                        ],
                                    }
                                ],
                            },
                            "_meta": {"io.modelcontextprotocol.registry/official": {"status": "active"}},
                        },
                        {
                            "server": {
                                "name": "com.example/weather",
                                "title": "Weather",
                                "description": "Forecasts.",
                                "remotes": [{"type": "streamable-http", "url": "https://weather.example.com/mcp"}],
                            },
                        },
                        {
                            "server": {
                                "name": "com.example/headers-only",
                                "description": "Needs an API key header.",
                                "remotes": [
                                    {
                                        "type": "streamable-http",
                                        "url": "https://api.example.com/mcp",
                                        "headers": [{"name": "Authorization", "isRequired": True}],
                                    }
                                ],
                            },
                        },
                        {"server": {"name": "no-description"}},
                    ],
                    "metadata": {"nextCursor": "com.example/weather:1.0.0"},
                },
            ),
        }
    ).install(monkeypatch)

    page = await public_catalogs.list_mcp_servers(q="files", cursor="prev", limit=30)

    assert page["has_more"] is True and page["cursor"] == "com.example/weather:1.0.0"
    assert dict(upstream.requests[0].url.params) == {
        "limit": "30",
        "version": "latest",
        "search": "files",
        "cursor": "prev",
    }
    files, weather, headers_only = page["items"]

    assert files["id"] == "registry:io.github.acme/files"
    assert files["display_name"] == "Files"
    assert files["author"] == "acme"
    assert files["installable"] is True
    recipe = files["install_recipe"]
    assert recipe["kind"] == "package" and recipe["command"] == "npx"
    assert recipe["package"] == "@acme/files-mcp@1.2.0"
    assert recipe["runtime_arguments"][0]["template"] == "-y"
    assert recipe["environment"] == [
        {"name": "FILES_ROOT", "template": "{value}", "field_bindings": {"value": "package:0:env:0"}},
    ]
    # An environment variable is labelled by its name; the registry's text describes it.
    assert recipe["fields"][0]["required"] is True
    assert recipe["fields"][0]["label"] == "FILES_ROOT"
    assert recipe["fields"][0]["description"] == "Root folder"

    assert weather["display_name"] == "Weather"
    assert weather["url"] == "https://weather.example.com/mcp"
    assert weather["install_recipe"]["kind"] == "remote"

    # Registry header definitions have nowhere to go in the MCP config yet.
    assert headers_only["installable"] is False
    assert headers_only["install_recipe"] is None
    assert headers_only["unavailable_reason"]


def test_registry_entries_that_are_not_active_cannot_be_installed() -> None:
    server = public_catalogs.registry_server(
        {
            "server": {
                "name": "com.example/old",
                "description": "Old server.",
                "remotes": [{"type": "sse", "url": "https://old.example.com/sse"}],
            },
            "_meta": {"io.modelcontextprotocol.registry/official": {"status": "deprecated"}},
        }
    )

    assert server is not None
    assert server["installable"] is False
    assert server["registry_status"] == "deprecated"
    assert "deprecated" in server["unavailable_reason"]
