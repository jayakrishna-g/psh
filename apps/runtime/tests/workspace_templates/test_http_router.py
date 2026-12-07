from __future__ import annotations

import asyncio
import json
import shutil
from pathlib import Path, PurePosixPath
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from local_runtime.deps import get_gateway_proxy, get_settings
from local_runtime.workspace_templates import http_router as workspace_template_router
from local_runtime.workspace_templates.bundled import (
    BUNDLED_GENERAL_TEMPLATE,
    read_bundled_general_files,
)
from local_runtime.workspace_templates.cache import (
    CachedWorkspaceTemplateCatalog,
    WorkspaceTemplateCache,
)
from local_runtime.workspace_templates.http_router import (
    ApplyWorkspaceTemplateRequest,
    _download_gitlab_location,
    apply_exploration_workspace_template,
    router,
)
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


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _catalog_path() -> Path:
    return _repo_root() / "packages" / "runtime-bundle" / "workspace-templates" / "data.json"


# The marketplace workspace-template catalog ships with the hosted services;
# this repository carries only the runtime bundle's General template payload.
needs_catalog = pytest.mark.skipif(
    not _catalog_path().is_file(),
    reason="needs the marketplace workspace-template catalog (packages/runtime-bundle/workspace-templates/data.json), "
    "which ships with the hosted services",
)


def _workspace_template_entries() -> list[dict]:
    if not _catalog_path().is_file():
        return []
    catalog = json.loads(_catalog_path().read_text(encoding="utf-8"))
    return catalog["workspace_templates"]


def _settings(data_dir: Path) -> SimpleNamespace:
    return SimpleNamespace(gitlab_pat="", resolved_data_dir=data_dir)


def _client(gateway: _Gateway, data_dir: Path) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_gateway_proxy] = lambda: gateway
    app.dependency_overrides[get_settings] = lambda: _settings(data_dir)
    return TestClient(app)


@needs_catalog
def test_bundled_general_matches_marketplace_metadata_and_root_payload() -> None:
    marketplace_general = next(
        template
        for template in _workspace_template_entries()
        if template["category"] == "general"
    )
    assert BUNDLED_GENERAL_TEMPLATE.model_dump(mode="json", exclude_none=True) == (
        marketplace_general
    )

    source_root = _repo_root() / marketplace_general["location"]["path"]
    expected = {
        path.relative_to(source_root).as_posix(): path.read_bytes()
        for path in source_root.rglob("*")
        if path.is_file() and path.name != ".DS_Store"
    }
    actual = {
        relative.as_posix(): content
        for relative, content in read_bundled_general_files()
    }
    assert actual == expected


@pytest.mark.asyncio
async def test_apply_workspace_template_downloads_location_and_writes_psh_files(tmp_path) -> None:
    template_root = tmp_path / "template"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Presentation Workspace", encoding="utf-8")
    (template_root / "mcp.json").write_text('{"mcpServers": {}}', encoding="utf-8")
    (template_root / ".DS_Store").write_text("ignored", encoding="utf-8")
    asset_dir = template_root / "skills" / "brand-pptx" / "assets"
    asset_dir.mkdir(parents=True)
    (asset_dir / "brand-wordmark-black.png").write_bytes(b"wordmark")

    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    psh_dir = workspace_root / ".psh"
    psh_dir.mkdir()
    (psh_dir / "Agents.md").write_text("custom instructions", encoding="utf-8")

    gateway = _Gateway(
        {
            "category": "presentation",
            "display_name": "Presentation",
            "description": "Build slides.",
            "version": "1.0.0",
            "location": {
                "type": "file",
                "path": str(template_root),
            },
        }
    )

    result = await apply_exploration_workspace_template(
        ApplyWorkspaceTemplateRequest(
            category="presentation",
            workspace_root=str(workspace_root),
        ),
        gateway=gateway,
        settings=_settings(tmp_path / "runtime-data"),
    )

    assert result.ok is True
    assert str(psh_dir / "mcp.json") in result.files
    wordmark_path = psh_dir / "skills" / "brand-pptx" / "assets" / "brand-wordmark-black.png"
    assert str(wordmark_path) in result.files
    assert (psh_dir / "Agents.md").read_text(encoding="utf-8") == "custom instructions"
    assert (psh_dir / "mcp.json").read_text(encoding="utf-8") == '{"mcpServers": {}}'
    assert wordmark_path.read_bytes() == b"wordmark"
    assert not (psh_dir / ".DS_Store").exists()
    assert gateway.calls == [
        {
            "method": "GET",
            "path": "/v1/store/workspace-templates/exploration/presentation",
            "gateway_url": None,
            "json_body": None,
        },
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "workspace_template",
                "resource_id": "presentation",
                "source": "marketplace",
            },
        },
    ]


def test_admin_published_template_category_is_cached_listed_and_applied(tmp_path) -> None:
    template_root = tmp_path / "data-analysis-template"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Analyze the dataset", encoding="utf-8")
    metadata = {
        "category": "data-analysis",
        "display_name": "Data Analysis",
        "description": "Explore data and communicate findings.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(template_root)},
    }
    gateway = _Gateway({"items": [metadata]})
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    with _client(gateway, tmp_path / "runtime-data") as client:
        listed = client.get("/api/workspace-templates/exploration")
        gateway.payload = metadata
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={
                "category": "data-analysis",
                "workspace_root": str(workspace_root),
            },
        )

    assert listed.status_code == 200
    assert [item["category"] for item in listed.json()["items"]] == [
        "general",
        "data-analysis",
    ]
    assert listed.json()["items"][1]["display_name"] == "Data Analysis"
    assert applied.status_code == 200
    assert (workspace_root / ".psh" / "Agents.md").read_text(encoding="utf-8") == (
        "Analyze the dataset"
    )
    assert [call["path"] for call in gateway.calls] == [
        "/v1/store/workspace-templates/exploration",
        "/v1/store/downloads",
    ]


@needs_catalog
@pytest.mark.parametrize(
    "template",
    _workspace_template_entries(),
    ids=lambda template: template["category"],
)
def test_marketplace_template_metadata_constructs_workspace_from_root_payloads(
    tmp_path,
    template: dict,
) -> None:
    source_root = _repo_root() / template["location"]["path"]
    workspace_root = tmp_path / template["category"]
    workspace_root.mkdir()

    gateway = _Gateway(
        {
            **template,
            "location": {
                **template["location"],
                "type": "file",
                "path": str(source_root),
            },
        }
    )

    with _client(gateway, tmp_path / "runtime-data") as client:
        response = client.post(
            "/api/workspace-templates/exploration/apply",
            json={
                "category": template["category"],
                "workspace_root": str(workspace_root),
            },
        )

    assert response.status_code == 200
    result = response.json()
    assert result["ok"] is True
    assert gateway.calls == [
        {
            "method": "GET",
            "path": f"/v1/store/workspace-templates/exploration/{template['category']}",
            "gateway_url": None,
            "json_body": None,
        },
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "workspace_template",
                "resource_id": template["category"],
                "source": "marketplace",
            },
        },
    ]

    psh_dir = workspace_root / ".psh"
    expected_relative_files = {
        path.relative_to(source_root).as_posix()
        for path in source_root.rglob("*")
        if path.is_file() and path.name != ".DS_Store"
    }
    actual_relative_files = {
        Path(path).relative_to(psh_dir).as_posix()
        for path in result["files"]
    }
    assert actual_relative_files == expected_relative_files
    assert all((psh_dir / relative).is_file() for relative in expected_relative_files)

    assert (psh_dir / "Agents.md").read_text(encoding="utf-8").strip()
    assert isinstance(json.loads((psh_dir / "mcp.json").read_text(encoding="utf-8")), dict)
    skills_manifest = json.loads((psh_dir / "skills.json").read_text(encoding="utf-8"))
    assert isinstance(skills_manifest["skills"], list)


@needs_catalog
def test_apply_real_presentation_template_clones_expected_files_and_skills_via_http(
    tmp_path,
) -> None:
    source_root = _repo_root() / "packages" / "runtime-bundle" / "workspace-templates" / "Presentation"
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    gateway = _Gateway(
        {
            "category": "presentation",
            "display_name": "Presentation",
            "description": "Build slides.",
            "version": "1.0.0",
            "location": {
                "type": "file",
                "path": str(source_root),
            },
        }
    )

    with _client(gateway, tmp_path / "runtime-data") as client:
        response = client.post(
            "/api/workspace-templates/exploration/apply",
            json={
                "category": "presentation",
                "workspace_root": str(workspace_root),
            },
        )

    assert response.status_code == 200
    result = response.json()
    assert result["ok"] is True
    assert gateway.calls == [
        {
            "method": "GET",
            "path": "/v1/store/workspace-templates/exploration/presentation",
            "gateway_url": None,
            "json_body": None,
        },
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "workspace_template",
                "resource_id": "presentation",
                "source": "marketplace",
            },
        },
    ]

    psh_dir = workspace_root / ".psh"
    expected_relative_files = {
        path.relative_to(source_root).as_posix()
        for path in source_root.rglob("*")
        if path.is_file() and path.name != ".DS_Store"
    }
    actual_relative_files = {
        Path(path).relative_to(psh_dir).as_posix()
        for path in result["files"]
    }
    assert actual_relative_files == expected_relative_files

    assert (psh_dir / "Agents.md").read_text(encoding="utf-8").startswith(
        "# Presentation Workspace"
    )
    assert json.loads((psh_dir / "mcp.json").read_text(encoding="utf-8")) == {"mcpServers": {}}
    skills_manifest = json.loads((psh_dir / "skills.json").read_text(encoding="utf-8"))
    assert [skill["skillId"] for skill in skills_manifest["skills"]] == ["pptx", "pdf"]

    # Every template file arrives unchanged, binary assets included.
    for relative in expected_relative_files:
        assert (psh_dir / relative).read_bytes() == (source_root / relative).read_bytes(), relative


def test_cached_template_list_warms_payload_and_apply_reuses_it_offline(tmp_path) -> None:
    template_root = tmp_path / "template"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Cached instructions", encoding="utf-8")
    (template_root / "skills.json").write_text('{"skills": []}', encoding="utf-8")
    metadata = {
        "category": "writing",
        "display_name": "Writing",
        "description": "A cached starter.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(template_root)},
    }
    gateway = _Gateway({"items": [metadata]})
    data_dir = tmp_path / "runtime-data"

    with _client(gateway, data_dir) as client:
        listed = client.get("/api/workspace-templates/exploration")

        assert listed.status_code == 200
        assert [item["category"] for item in listed.json()["items"]] == [
            "general",
            "writing",
        ]
        assert listed.json()["items"][1] == {
            "category": "writing",
            "display_name": "Writing",
            "description": "A cached starter.",
            "version": "1.0.0",
            "cached": True,
        }

        shutil.rmtree(template_root)
        gateway.payload = RuntimeError("offline")
        workspace_root = tmp_path / "workspace"
        workspace_root.mkdir()
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "writing", "workspace_root": str(workspace_root)},
        )

    assert applied.status_code == 200
    assert (workspace_root / ".psh" / "Agents.md").read_text(encoding="utf-8") == (
        "Cached instructions"
    )
    assert gateway.calls == [
        {
            "method": "GET",
            "path": "/v1/store/workspace-templates/exploration",
            "gateway_url": None,
            "json_body": None,
        },
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "workspace_template",
                "resource_id": "writing",
                "source": "marketplace",
            },
        },
    ]
    assert list((data_dir / "cache" / "workspace-templates" / "snapshots").glob("*/manifest.json"))


def test_template_list_returns_only_complete_cached_payloads(tmp_path) -> None:
    valid_root = tmp_path / "valid"
    valid_root.mkdir()
    (valid_root / "Agents.md").write_text("Ready", encoding="utf-8")
    gateway = _Gateway(
        {
            "items": [
                {
                    "category": "presentation",
                    "display_name": "Presentation",
                    "description": "Ready.",
                    "version": "1.0.0",
                    "location": {"type": "file", "path": str(valid_root)},
                },
                {
                    "category": "writing",
                    "display_name": "Writing",
                    "description": "Missing.",
                    "version": "1.0.0",
                    "location": {"type": "file", "path": str(tmp_path / "missing")},
                },
            ]
        }
    )

    with _client(gateway, tmp_path / "runtime-data") as client:
        response = client.get("/api/workspace-templates/exploration")

    assert response.status_code == 200
    assert [item["category"] for item in response.json()["items"]] == [
        "general",
        "presentation",
    ]
    assert "Writing could not be cached" in response.json()["warning"]


def test_template_list_uses_stale_complete_cache_when_marketplace_is_offline(tmp_path) -> None:
    template_root = tmp_path / "template"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Offline ready", encoding="utf-8")
    gateway = _Gateway(
        {
            "items": [
                {
                    "category": "writing",
                    "display_name": "Writing",
                    "description": "Ready offline.",
                    "version": "1.0.0",
                    "location": {"type": "file", "path": str(template_root)},
                }
            ]
        }
    )

    with _client(gateway, tmp_path / "runtime-data") as client:
        assert client.get("/api/workspace-templates/exploration").status_code == 200
        gateway.payload = RuntimeError("offline")
        response = client.get("/api/workspace-templates/exploration?refresh=true")

    assert response.status_code == 200
    assert response.json()["stale"] is True
    assert [item["category"] for item in response.json()["items"]] == [
        "general",
        "writing",
    ]
    assert "Marketplace is unavailable" in response.json()["warning"]


def test_template_list_without_cache_returns_bundled_general_when_marketplace_is_offline(
    tmp_path,
) -> None:
    gateway = _Gateway(RuntimeError("offline"))

    with _client(gateway, tmp_path / "runtime-data") as client:
        response = client.get("/api/workspace-templates/exploration")

    assert response.status_code == 200
    assert response.json()["stale"] is True
    assert [item["category"] for item in response.json()["items"]] == ["general"]
    assert response.json()["items"][0]["cached"] is True
    assert "Marketplace is unavailable" in response.json()["warning"]


def test_bundled_general_constructs_workspace_when_marketplace_is_offline(tmp_path) -> None:
    gateway = _Gateway(RuntimeError("offline"))
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    with _client(gateway, tmp_path / "runtime-data") as client:
        response = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "general", "workspace_root": str(workspace_root)},
        )

    assert response.status_code == 200
    psh_dir = workspace_root / ".psh"
    source_root = _repo_root() / "packages" / "runtime-bundle" / "workspace-templates" / "General"
    assert {
        Path(path).relative_to(psh_dir).as_posix()
        for path in response.json()["files"]
    } == {
        path.relative_to(source_root).as_posix()
        for path in source_root.rglob("*")
        if path.is_file() and path.name != ".DS_Store"
    }
    assert (psh_dir / "Agents.md").read_bytes() == (source_root / "Agents.md").read_bytes()
    assert json.loads((psh_dir / "skills.json").read_text(encoding="utf-8")) == {
        "skills": []
    }


def test_direct_apply_cache_does_not_hide_the_complete_catalog(tmp_path) -> None:
    presentation_root = tmp_path / "presentation"
    writing_root = tmp_path / "writing"
    presentation_root.mkdir()
    writing_root.mkdir()
    (presentation_root / "Agents.md").write_text("Presentation", encoding="utf-8")
    (writing_root / "Agents.md").write_text("Writing", encoding="utf-8")
    presentation = {
        "category": "presentation",
        "display_name": "Presentation",
        "description": "Presentation.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(presentation_root)},
    }
    writing = {
        "category": "writing",
        "display_name": "Writing",
        "description": "Writing.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(writing_root)},
    }
    gateway = _Gateway(presentation)
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    with _client(gateway, tmp_path / "runtime-data") as client:
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "presentation", "workspace_root": str(workspace_root)},
        )
        gateway.payload = {"items": [presentation, writing]}
        listed = client.get("/api/workspace-templates/exploration")

    assert applied.status_code == 200
    assert listed.status_code == 200
    assert [item["category"] for item in listed.json()["items"]] == [
        "general",
        "presentation",
        "writing",
    ]
    assert [call["path"] for call in gateway.calls] == [
        "/v1/store/workspace-templates/exploration/presentation",
        "/v1/store/downloads",
        "/v1/store/workspace-templates/exploration",
    ]


def test_direct_apply_refresh_keeps_complete_catalog_stale(tmp_path) -> None:
    old_root = tmp_path / "writing-v1"
    new_root = tmp_path / "writing-v2"
    old_root.mkdir()
    new_root.mkdir()
    (old_root / "Agents.md").write_text("Version one", encoding="utf-8")
    (new_root / "Agents.md").write_text("Version two", encoding="utf-8")
    old_template = WorkspaceTemplateMetadata(
        category="writing",
        display_name="Writing",
        description="Versioned.",
        version="1.0.0",
        location=WorkspaceTemplateLocation(type="file", path=str(old_root)),
    )
    new_template = old_template.model_copy(
        update={
            "version": "2.0.0",
            "location": WorkspaceTemplateLocation(type="file", path=str(new_root)),
        }
    )
    data_dir = tmp_path / "runtime-data"
    cache = WorkspaceTemplateCache(data_dir)
    cache.store_snapshot(
        old_template,
        [(PurePosixPath("Agents.md"), b"Version one")],
    )
    cache.write_catalog(
        CachedWorkspaceTemplateCatalog(
            fetched_at=0,
            complete=True,
            items=[old_template],
        )
    )
    gateway = _Gateway(new_template.model_dump(mode="json"))
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    with _client(gateway, data_dir) as client:
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "writing", "workspace_root": str(workspace_root)},
        )
        refreshed_catalog = cache.read_catalog()
        gateway.payload = {"items": [new_template.model_dump(mode="json")]}
        listed = client.get("/api/workspace-templates/exploration")

    assert applied.status_code == 200
    assert (workspace_root / ".psh" / "Agents.md").read_text(encoding="utf-8") == (
        "Version two"
    )
    assert refreshed_catalog is not None
    assert refreshed_catalog.complete is True
    assert refreshed_catalog.fetched_at == 0
    assert listed.status_code == 200
    assert [call["path"] for call in gateway.calls] == [
        "/v1/store/workspace-templates/exploration/writing",
        "/v1/store/downloads",
        "/v1/store/workspace-templates/exploration",
    ]


def test_template_version_refreshes_cached_payload(tmp_path) -> None:
    template_root = tmp_path / "template"
    template_root.mkdir()
    instructions = template_root / "Agents.md"
    instructions.write_text("Version one", encoding="utf-8")
    metadata = {
        "category": "general",
        "display_name": "General",
        "description": "Versioned.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(template_root)},
    }
    gateway = _Gateway({"items": [metadata]})

    with _client(gateway, tmp_path / "runtime-data") as client:
        assert client.get("/api/workspace-templates/exploration").status_code == 200
        instructions.write_text("Version two", encoding="utf-8")
        gateway.payload = {"items": [{**metadata, "version": "2.0.0"}]}
        refreshed = client.get("/api/workspace-templates/exploration?refresh=true")
        workspace_root = tmp_path / "workspace-v2"
        workspace_root.mkdir()
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "general", "workspace_root": str(workspace_root)},
        )

    assert refreshed.status_code == 200
    assert refreshed.json()["items"][0]["version"] == "2.0.0"
    assert applied.status_code == 200
    assert (workspace_root / ".psh" / "Agents.md").read_text(encoding="utf-8") == "Version two"
    assert [call["path"] for call in gateway.calls] == [
        "/v1/store/workspace-templates/exploration",
        "/v1/store/workspace-templates/exploration",
        "/v1/store/downloads",
    ]


def test_failed_version_refresh_keeps_last_complete_snapshot(tmp_path) -> None:
    template_root = tmp_path / "template"
    template_root.mkdir()
    (template_root / "Agents.md").write_text("Version one", encoding="utf-8")
    metadata = {
        "category": "writing",
        "display_name": "Writing",
        "description": "Versioned.",
        "version": "1.0.0",
        "location": {"type": "file", "path": str(template_root)},
    }
    gateway = _Gateway({"items": [metadata]})
    data_dir = tmp_path / "runtime-data"

    with _client(gateway, data_dir) as client:
        assert client.get("/api/workspace-templates/exploration").status_code == 200
        cache = WorkspaceTemplateCache(data_dir)
        catalog = cache.read_catalog()
        assert catalog is not None
        catalog.fetched_at = 0
        cache.write_catalog(catalog)
        shutil.rmtree(template_root)
        gateway.payload = {
            **metadata,
            "version": "2.0.0",
            "location": {"type": "file", "path": str(template_root)},
        }
        workspace_root = tmp_path / "workspace"
        workspace_root.mkdir()
        applied = client.post(
            "/api/workspace-templates/exploration/apply",
            json={"category": "writing", "workspace_root": str(workspace_root)},
        )

    assert applied.status_code == 200
    assert (workspace_root / ".psh" / "Agents.md").read_text(encoding="utf-8") == "Version one"
    retained = WorkspaceTemplateCache(data_dir).read_catalog()
    assert retained is not None
    assert retained.items[0].version == "1.0.0"


@pytest.mark.asyncio
async def test_concurrent_cache_requests_download_one_snapshot(tmp_path, monkeypatch) -> None:
    template = WorkspaceTemplateMetadata(
        category="writing",
        display_name="Writing",
        description="Concurrent.",
        version="1.0.0",
        location=WorkspaceTemplateLocation(type="file", path=str(tmp_path / "unused")),
    )
    cache = WorkspaceTemplateCache(tmp_path / "runtime-data")
    calls = 0

    async def fake_download(_location, _settings):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.01)
        return [(PurePosixPath("Agents.md"), b"Cached once")]

    monkeypatch.setattr(
        workspace_template_router,
        "_download_template_location",
        fake_download,
    )

    await asyncio.gather(
        workspace_template_router._ensure_template_cached(
            template,
            cache,
            _settings(tmp_path / "runtime-data"),
        ),
        workspace_template_router._ensure_template_cached(
            template,
            cache,
            _settings(tmp_path / "runtime-data"),
        ),
    )

    assert calls == 1
    assert cache.has_snapshot(template)


@pytest.mark.asyncio
async def test_gitlab_template_download_fetches_every_listed_file() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/repository/tree"):
            return httpx.Response(
                200,
                json=[
                    {
                        "type": "blob",
                        "path": "packages/runtime-bundle/workspace-templates/General/Agents.md",
                    }
                ],
            )
        assert request.url.path.endswith("/raw")
        assert request.headers["PRIVATE-TOKEN"] == "test-token"
        return httpx.Response(200, content=b"Downloaded instructions")

    location = WorkspaceTemplateLocation(
        type="gitlab",
        base_url="https://gitlab.test",
        project_id="group%2Frepo",
        ref="main",
        path="packages/runtime-bundle/workspace-templates/General",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        files = await _download_gitlab_location(client, location, gitlab_pat="test-token")

    assert files == [(PurePosixPath("Agents.md"), b"Downloaded instructions")]


@pytest.mark.asyncio
async def test_gitlab_template_download_aborts_on_partial_failure() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/repository/tree"):
            return httpx.Response(
                200,
                json=[
                    {
                        "type": "blob",
                        "path": "packages/runtime-bundle/workspace-templates/General/Agents.md",
                    }
                ],
            )
        return httpx.Response(503)

    location = WorkspaceTemplateLocation(
        type="gitlab",
        base_url="https://gitlab.test",
        project_id="group%2Frepo",
        ref="main",
        path="packages/runtime-bundle/workspace-templates/General",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(HTTPException, match="file download failed") as exc:
            await _download_gitlab_location(client, location, gitlab_pat="test-token")

    assert exc.value.status_code == 502
