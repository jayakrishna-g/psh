"""Runtime API tests for chat preference updates and store proxying."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import quote

import httpx
import httpx2
import local_runtime.gateway.health as gateway_health
import local_runtime.llm.clients as llm_clients_module
import local_runtime.llm.registry_base as llm_registry_base_module
import local_runtime.llm.registry_catalog as llm_registry_catalog_module
import local_runtime.main as runtime_main
import pytest
from fastapi.testclient import TestClient
from local_runtime import client_compat
from local_runtime.chat.suggestions import SuggestionUnavailable
from local_runtime.gateway.proxy import GatewayProxy, GatewayProxyError
from local_runtime.main import create_runtime_app
from local_runtime.mcp.defaults import MR_HUB_SERVER_ID
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.data_meta import (
    DATA_COMPATIBILITY_MINIMUM_RUNTIME_VERSION,
    DATA_META_SCHEMA_VERSION,
    RuntimeTooOldForDataError,
    assert_runtime_can_open_data,
    read_data_meta,
    write_data_meta,
)
from local_runtime.persistence.sql.session import create_engine, create_session_factory
from local_runtime.runtime import http_router as health_routes
from sqlalchemy import text

from tests.runtime.api_fakes import _gateway_offline, _normalized_payload


@pytest.fixture(autouse=True)
def _isolate_api_dependencies(tmp_path, monkeypatch):
    """Exercise the in-process API without machine skills or real HTTP egress."""
    home = tmp_path / "isolated-home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: home))

    # Both stacks: the runtime's own (httpx2) and the httpx one MCP's SDK and
    # cairnly_sdk still use. TestClient's ASGI transport and explicit provider
    # MockTransports still run.
    for lib in (httpx, httpx2):

        def offline(_transport, request, lib=lib):
            raise lib.ConnectError("Real HTTP is disabled in Runtime API tests", request=request)

        async def offline_async(_transport, request, lib=lib):
            raise lib.ConnectError("Real HTTP is disabled in Runtime API tests", request=request)

        monkeypatch.setattr(lib.HTTPTransport, "handle_request", offline)
        monkeypatch.setattr(lib.AsyncHTTPTransport, "handle_async_request", offline_async)


def _seed_auth(runtime_settings, payload: dict[str, object]) -> None:
    """Persist an auth payload through the runtime's real token store so the
    app (built from the same settings) reads it back. The runtime keys storage
    off ``auth_path``; we must use that store rather than writing a raw file."""
    from local_runtime.persistence.auth.kv_store import KeyValueAuthStore, build_filetree_kv

    store = KeyValueAuthStore(build_filetree_kv(runtime_settings.auth_path.with_name("auth-store")))
    asyncio.run(store.save(payload))


def _write_auth_user(runtime_settings, user_id: str = "user-1") -> None:
    _seed_auth(
        runtime_settings,
        {
            "session_token": "session-token",
            "user": {"id": user_id, "email": f"{user_id}@example.test"},
        },
    )


def _marketplace_provider_presets_payload(
    display_name: str = "OpenAI from Marketplace",
) -> dict[str, object]:
    return {
        "version": 1,
        "providers": [
            {
                "kind": "openai",
                "display_name": display_name,
                "description": "Marketplace-served preset.",
                "icon_key": "openai",
                "brand_color": "#10A37F",
                "base_url": "https://api.openai.com/v1",
                "base_url_editable": False,
                "system_managed": False,
                "readonly": False,
                "auth": {
                    "type": "api_key",
                    "field_label": "API key",
                    "placeholder": "sk-...",
                    "help": "Create an API key in the OpenAI dashboard.",
                    "api_key_url": "https://platform.openai.com/api-keys",
                },
                "docs_url": "https://developers.openai.com/api/reference/overview",
                "model_discovery": {
                    "strategy": "openai_models",
                    "path": "/models",
                    "requires_api_key": True,
                },
            }
        ],
    }


def test_auth_session_token_returns_persisted_session_token(runtime_settings) -> None:
    _seed_auth(
        runtime_settings,
        {
            "session_token": "session-token-123",
            "access_token": "legacy-token",
            "provider": "supabase",
        },
    )
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")

    with TestClient(app) as client:
        response = client.get(
            "/api/auth/session-token",
            headers={"Authorization": "Bearer runtime-token"},
        )

    assert response.status_code == 200
    assert response.json() == {"session_token": "session-token-123"}


def test_auth_session_token_requires_runtime_auth_token(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")
    with TestClient(app) as client:
        response = client.get("/api/auth/session-token")
    assert response.status_code == 401


@pytest.mark.parametrize(
    "headers",
    [None, {"Authorization": "Bearer wrong-runtime-token"}],
)
def test_scratchpad_routes_require_runtime_auth_token(
    runtime_settings,
    headers: dict[str, str] | None,
) -> None:
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")
    with TestClient(app) as client:
        response = client.post(
            "/api/workspaces/ws_auth_boundary/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
            headers=headers,
        )

    assert response.status_code == 401


def test_legacy_oss_image_routes_are_not_exposed(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")
    headers = {"Authorization": "Bearer runtime-token"}

    with TestClient(app) as client:
        presign = client.post(
            "/api/upload/presign",
            json={
                "filename": "image.png",
                "content_type": "image/png",
                "size": 4,
            },
            headers=headers,
        )
        proxy = client.get(
            "/api/upload/image",
            params={"url": "https://example.com/image.png"},
            headers=headers,
        )

    assert presign.status_code == 404
    assert proxy.status_code == 404


def test_auth_session_token_returns_401_without_desktop_session(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.get("/api/auth/session-token")
    assert response.status_code == 401


def test_mcp_config_lists_mr_hub_as_an_authenticated_opt_in(runtime_settings) -> None:
    # MR Hub is available in the catalog but is selected per chat, rather
    # than enabled by default.
    _write_auth_user(runtime_settings)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get(f"/api/mcp/config?workspace_root={runtime_settings.default_cwd}")

    assert response.status_code == 200
    body = response.json()
    assert body["mcp_servers"] == {}
    runtime_servers = body["runtime_mcp_servers"]
    assert [server["server_id"] for server in runtime_servers] == [MR_HUB_SERVER_ID]
    assert runtime_servers[0]["runtime_managed"] is True
    assert runtime_servers[0]["enabled_by_default"] is False
    assert runtime_servers[0]["enabled"] is True
    assert body["enabled_mcp_servers"] == runtime_servers


def test_mcp_config_marks_runtime_default_unavailable_without_auth(runtime_settings) -> None:
    # The catalog still lists MR Hub, but unauthenticated clients cannot enable it.
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/mcp/config/global")

    assert response.status_code == 200
    body = response.json()
    runtime_servers = body["runtime_mcp_servers"]
    assert [server["server_id"] for server in runtime_servers] == [MR_HUB_SERVER_ID]
    assert runtime_servers[0]["enabled"] is False
    assert runtime_servers[0]["enabled_by_default"] is False
    assert runtime_servers[0]["unavailable_reason"] == "Sign in to Cairnly to enable this MCP server."
    assert body["enabled_mcp_servers"] == []


def test_store_mcp_servers_uses_marketplace_catalog(runtime_settings, monkeypatch) -> None:
    # Runtime returns the Marketplace catalog without adding local defaults.
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert method == "GET"
        assert path == "/v1/store/mcp-servers"
        return [{"server_id": "catalog_mcp", "display_name": "Catalog MCP"}]

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/store/mcp-servers")

    assert response.status_code == 200
    servers = response.json()
    assert [server["server_id"] for server in servers] == ["catalog_mcp"]


def test_llm_models_route_proxies_gateway_catalog(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert method == "GET"
        assert path == "/llm/v1/models"
        assert gateway_url is None
        assert json_body is None
        return {
            "object": "list",
            "data": [
                {
                    "id": "kimi-k2.6",
                    "display_name": "Kimi K2.6",
                    "context_length": 200_000,
                }
            ],
        }

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/llm/v1/models")

    assert response.status_code == 200
    assert response.json()["object"] == "list"
    assert response.json()["data"] == [
        {
            "id": "kimi-k2.6",
            "llm_id": "kimi-k2.6",
            "display_name": "Kimi K2.6",
            "model_name": "kimi-k2.6",
            "context_length": 200_000,
            "provider_id": "cairnly_gateway",
            "upstream_provider_id": None,
            "execution_route": "llm_proxy",
            "provider_kind": "cairnly_gateway",
            "provider_label": "Hosted Models through Cairnly Gateway",
            "readonly": True,
            "runtime_managed": True,
            "incognito": False,
            "supports_reasoning": False,
            "reasoning_levels": None,
            "supports_image_input": False,
            "supports_document_input": False,
            "supports_multiple_system_messages": True,
            "pricing": None,
        }
    ]


def test_incognito_catalog_uses_authenticated_gateway_and_only_incognito_profiles(
    runtime_settings,
    monkeypatch,
) -> None:
    _write_auth_user(runtime_settings)

    async def fail_get_llm_provider_presets(self, *, method, path, gateway_url=None, json_body=None):
        raise AssertionError("Incognito catalog must not load Marketplace providers")

    async def fail_get_llm_prices(self, *, method, path, gateway_url=None, json_body=None):
        raise AssertionError("Incognito catalog must not load Marketplace pricing")

    incognito_catalog_calls = 0

    async def get_incognito_catalog(
        self, *, method, path, gateway_url=None, json_body=None, extra_headers=None,
    ):
        nonlocal incognito_catalog_calls
        incognito_catalog_calls += 1
        assert path == "/v1/store/llm/incognito-models"
        return {
            "version": 4,
            "data": [
                {
                    "llm_id": "private-mimo",
                    "model_name": "private-mimo",
                    "display_name": "MiMo",
                    "context_length": 64_000,
                },
                {
                    "llm_id": "private-glm",
                    "model_name": "private-glm",
                    "display_name": "GLM",
                    "context_length": 256_000,
                },
            ],
        }

    async def fail_cairnly_gateway(self, *, method, path, gateway_url=None, json_body=None):
        raise AssertionError("Incognito catalog must not call Cairnly Gateway")

    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_provider_presets",
        fail_get_llm_provider_presets,
    )
    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_prices",
        fail_get_llm_prices,
    )
    monkeypatch.setattr(GatewayProxy, "request_json", get_incognito_catalog)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        models_response = client.get("/llm/v1/models?incognito=true")
        providers_response = client.get("/api/llm/providers?incognito=true")

    assert models_response.status_code == 200
    models = models_response.json()["data"]
    assert [model["id"] for model in models] == [
        "private-mimo",
        "private-glm",
    ]
    assert {model["provider_kind"] for model in models} == {"cairnly_gateway"}
    assert all(model["incognito"] is True for model in models)
    assert {model["id"]: model["context_length"] for model in models} == {
        "private-mimo": 64_000,
        "private-glm": 256_000,
    }

    assert providers_response.status_code == 200
    providers = providers_response.json()
    assert [provider["kind"] for provider in providers] == ["cairnly_gateway"]
    assert providers[0]["has_api_key"] is True
    assert "api_key" not in providers[0]
    assert {model["id"]: model["context_length"] for model in providers[0]["models"]} == {
        "private-mimo": 64_000,
        "private-glm": 256_000,
    }
    assert incognito_catalog_calls == 1


def test_llm_models_route_caches_gateway_catalog_changes(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)
    catalog = {
        "object": "list",
        "data": [
            {
                "id": "kimi-k2.6",
                "display_name": "Kimi K2.6",
                "context_length": 200_000,
            },
            {
                "id": "gpt-5",
                "display_name": "GPT-5",
                "context_length": 400_000,
            },
        ],
    }
    calls: list[str] = []

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert method == "GET"
        assert path == "/llm/v1/models"
        assert gateway_url is None
        assert json_body is None
        calls.append(path)
        return catalog

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        first = client.get("/llm/v1/models")
        catalog = {
            "object": "list",
            "data": [
                {
                    "id": "kimi-k2.6",
                    "display_name": "Kimi K2.6",
                    "context_length": 256_000,
                },
                {
                    "id": "gpt-5",
                    "display_name": "GPT-5",
                    "context_length": 1_000_000,
                },
            ],
        }
        second = client.get("/llm/v1/models")

    assert first.status_code == 200
    assert first.json()["object"] == "list"
    assert [
        (model["id"], model["display_name"], model["context_length"], model["provider_id"])
        for model in first.json()["data"]
    ] == [
        ("kimi-k2.6", "Kimi K2.6", 200_000, "cairnly_gateway"),
        ("gpt-5", "GPT-5", 400_000, "cairnly_gateway"),
    ]
    assert second.status_code == 200
    assert second.json()["object"] == "list"
    assert [
        (model["id"], model["display_name"], model["context_length"], model["provider_id"])
        for model in second.json()["data"]
    ] == [
        ("kimi-k2.6", "Kimi K2.6", 200_000, "cairnly_gateway"),
        ("gpt-5", "GPT-5", 400_000, "cairnly_gateway"),
    ]
    assert calls == ["/llm/v1/models"]


def test_store_llms_compatibility_route_is_removed(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/store/llms")

    assert response.status_code == 404


def test_llm_provider_presets_include_known_providers(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/llm/provider-presets")

    assert response.status_code == 200
    payload = response.json()
    kinds = [provider["kind"] for provider in payload["providers"]]
    assert kinds == [
        "cairnly_gateway",
        "openai",
        "anthropic",
        "google_gla",
        "groq",
        "openrouter",
        "deepseek",
        "moonshot",
        "dashscope",
        "zhipu",
        "siliconflow",
        "ollama",
        "litellm",
        "openai_compatible",
    ]
    gateway = payload["providers"][0]
    assert gateway["system_managed"] is True
    assert gateway["readonly"] is True


def test_llm_provider_presets_prefer_marketplace_payload(
    runtime_settings,
    monkeypatch,
) -> None:
    async def fake_get_llm_provider_presets(self, *, headers=None, path, timeout=10):
        assert path == "/v1/store/llm/provider-presets"
        return _marketplace_provider_presets_payload()

    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_provider_presets",
        fake_get_llm_provider_presets,
    )
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/llm/provider-presets")

    assert response.status_code == 200
    assert response.json()["providers"][0]["display_name"] == "OpenAI from Marketplace"


@pytest.mark.parametrize("signed_in", [False, True])
def test_llm_catalog_asset_refresh_forces_marketplace_reload(
    runtime_settings,
    monkeypatch,
    signed_in,
) -> None:
    if signed_in:
        _write_auth_user(runtime_settings)
    state = {"display_name": "OpenAI v1"}
    preset_calls = 0
    price_calls = 0
    gateway_calls = []

    async def fake_get_llm_provider_presets(self, *, headers=None, path, timeout=10):
        nonlocal preset_calls
        preset_calls += 1
        assert path == "/v1/store/llm/provider-presets"
        return _marketplace_provider_presets_payload(str(state["display_name"]))

    async def fake_get_llm_prices(self, *, headers=None, path, timeout=10):
        nonlocal price_calls
        price_calls += 1
        assert path == "/v1/store/llm/prices"
        return {
            "source": "test",
            "models": {
                "openai/gpt-test": {
                    "in": 0.000001,
                    "out": 0.000002,
                    "context_length": 400_000,
                },
            },
        }

    async def fake_request_json(
        self, *, method, path, gateway_url=None, json_body=None, extra_headers=None,
    ):
        assert method == "GET"
        assert gateway_url is None
        assert json_body is None
        gateway_calls.append(path)
        if path == "/v1/store/llm/incognito-models":
            assert signed_in
            return {"version": 1, "data": []}
        assert path == "/llm/v1/models"
        assert extra_headers is None
        return {"object": "list", "data": []}

    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_provider_presets",
        fake_get_llm_provider_presets,
    )
    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_prices",
        fake_get_llm_prices,
    )
    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        first = client.get("/api/llm/provider-presets")
        state["display_name"] = "OpenAI v2"
        cached = client.get("/api/llm/provider-presets")
        refreshed = client.post("/api/llm/refresh-catalog-assets")
        after_refresh = client.get("/api/llm/provider-presets")

    assert first.status_code == 200
    assert first.json()["providers"][0]["display_name"] == "OpenAI v1"
    assert cached.status_code == 200
    assert cached.json()["providers"][0]["display_name"] == "OpenAI v1"
    assert refreshed.status_code == 200
    assert refreshed.json() == {
        "provider_presets": True,
        "prices": True,
        "incognito_models": signed_in,
    }
    assert after_refresh.status_code == 200
    assert after_refresh.json()["providers"][0]["display_name"] == "OpenAI v2"
    assert preset_calls == 2
    assert price_calls == 1
    assert gateway_calls == (
        ["/v1/store/llm/incognito-models", "/llm/v1/models"]
        if signed_in else []
    )


def test_llm_price_cache_retries_after_marketplace_failure(
    runtime_settings,
    monkeypatch,
) -> None:
    state = {"prices_fail": True, "price_calls": 0}

    async def fake_get_llm_provider_presets(self, *, headers=None, path, timeout=10):
        return _marketplace_provider_presets_payload()

    async def fake_get_llm_prices(self, *, headers=None, path, timeout=10):
        state["price_calls"] += 1
        if state["prices_fail"]:
            raise RuntimeError("prices unavailable")
        return {
            "source": "test",
            "models": {
                "openai/gpt-test": {
                    "in": 0.000001,
                    "out": 0.000002,
                    "context_length": 400_000,
                },
            },
        }

    monkeypatch.setattr(GatewayProxy, "request_json", _gateway_offline)
    monkeypatch.setattr(
        llm_registry_catalog_module,
        "MARKETPLACE_ERROR_CACHE_TTL_SECONDS",
        -1,
    )
    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_provider_presets",
        fake_get_llm_provider_presets,
    )
    monkeypatch.setattr(
        llm_registry_base_module.Marketplacer,
        "get_llm_prices",
        fake_get_llm_prices,
    )
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        created = client.post(
            "/api/llm/providers",
            json={"kind": "openai", "api_key": "secret-key"},
        )
        state["prices_fail"] = False
        added = client.post(
            "/api/llm/providers/openai/models",
            json={"model_name": "gpt-test"},
        )

    assert created.status_code == 200
    assert added.status_code == 200
    assert state["price_calls"] >= 2
    assert added.json()["models"][0]["pricing"] == {
        "input_per_mtok": 1.0,
        "output_per_mtok": 2.0,
        "source": "litellm",
    }
    assert added.json()["models"][0]["context_length"] == 400_000


def test_llm_registry_provider_crud_redacts_secrets_and_lists_added_models(
    runtime_settings, monkeypatch
) -> None:
    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert path == "/llm/v1/models"
        raise RuntimeError("gateway offline")

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        created = client.post(
            "/api/llm/providers",
            json={"kind": "openai", "api_key": "secret-key"},
        )
        assert created.status_code == 200
        body = created.json()
        assert body["id"] == "openai"
        assert body["has_api_key"] is True
        assert "api_key" not in body
        assert body["base_url"] == "https://api.openai.com/v1"

        renamed = client.patch(
            "/api/llm/providers/openai",
            json={"display_name": "Work OpenAI"},
        )
        assert renamed.status_code == 200
        assert renamed.json()["display_name"] == "Work OpenAI"

        added = client.post(
            "/api/llm/providers/openai/models",
            json={"model_name": "gpt-test", "context_length": 1234},
        )
        assert added.status_code == 200

        llm_id = quote("openai:gpt-test", safe="")
        updated = client.patch(
            f"/api/llm/providers/openai/models/{llm_id}",
            json={"context_length": 256_000},
        )
        assert updated.status_code == 200
        assert updated.json()["models"][0]["context_length"] == 256_000

        invalid = client.patch(
            f"/api/llm/providers/openai/models/{llm_id}",
            json={"context_length": 0},
        )
        assert invalid.status_code == 422

        listed = client.get("/llm/v1/models")
        assert listed.status_code == 200
        assert [model["id"] for model in listed.json()["data"]] == ["openai:gpt-test"]
        assert listed.json()["data"][0]["context_length"] == 256_000

        # Removing the model takes it back out of the registry listing.
        removed = client.delete(f"/api/llm/providers/openai/models/{llm_id}")
        assert removed.status_code == 200

        after_remove = client.get("/llm/v1/models")
        assert after_remove.status_code == 200
        assert after_remove.json()["data"] == []


def test_llm_registry_model_reasoning_update_and_clear(runtime_settings, monkeypatch) -> None:
    """Reasoning fields PATCH through to the registry; an explicit
    ``reasoning_levels: null`` clears a previous override back to the runtime
    default, while omitting the field leaves it untouched."""

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        raise RuntimeError("gateway offline")

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        client.post("/api/llm/providers", json={"kind": "openai", "api_key": "secret-key"})
        client.post("/api/llm/providers/openai/models", json={"model_name": "gpt-test"})
        llm_id = quote("openai:gpt-test", safe="")
        url = f"/api/llm/providers/openai/models/{llm_id}"

        def first_model(response):
            assert response.status_code == 200
            return response.json()["models"][0]

        # Enable reasoning with a custom level override.
        model = first_model(
            client.patch(url, json={"supports_reasoning": True, "reasoning_levels": ["low", "max"]})
        )
        assert model["supports_reasoning"] is True
        assert model["reasoning_levels"] == ["low", "max"]

        # Omitting reasoning_levels leaves the override untouched.
        model = first_model(client.patch(url, json={"display_name": "Renamed"}))
        assert model["reasoning_levels"] == ["low", "max"]

        # Explicit null clears the override back to the generic runtime default.
        model = first_model(client.patch(url, json={"reasoning_levels": None}))
        assert model["reasoning_levels"] == ["low", "medium", "high"]

        # Disabling reasoning drops the levels from the listing.
        model = first_model(client.patch(url, json={"supports_reasoning": False}))
        assert model["supports_reasoning"] is False
        assert model["reasoning_levels"] is None


def test_llm_registry_model_capability_update_invalidates_live_agents(
    runtime_settings, monkeypatch
) -> None:
    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        raise RuntimeError("gateway offline")

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)
    invalidated_llm_ids: list[str] = []

    with TestClient(app) as client:
        client.post("/api/llm/providers", json={"kind": "openai", "api_key": "secret-key"})
        client.post("/api/llm/providers/openai/models", json={"model_name": "strict-model"})

        # Only chats built on the edited model rebuild — not every live chat.
        def invalidate_agents_using_llm(llm_id: str) -> int:
            invalidated_llm_ids.append(llm_id)
            return 0

        def invalidate_all_agents() -> int:
            raise AssertionError("a model edit must not invalidate every chat")

        manager = app.other_asgi_app.state.manager
        monkeypatch.setattr(manager, "invalidate_agents_using_llm", invalidate_agents_using_llm)
        monkeypatch.setattr(manager, "invalidate_all_agents", invalidate_all_agents)
        llm_id = quote("openai:strict-model", safe="")
        response = client.patch(
            f"/api/llm/providers/openai/models/{llm_id}",
            json={
                "supports_image_input": True,
                "supports_multiple_system_messages": False,
            },
        )

    assert response.status_code == 200
    assert response.json()["models"][0]["supports_image_input"] is True
    assert response.json()["models"][0]["supports_multiple_system_messages"] is False
    assert invalidated_llm_ids == ["openai:strict-model"]


def test_llm_provider_bulk_delete_models(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        created = client.post(
            "/api/llm/providers",
            json={"kind": "openrouter", "api_key": "secret-key"},
        )
        provider_id = created.json()["id"]
        for name in ("model-a", "model-b", "model-c"):
            client.post(
                f"/api/llm/providers/{provider_id}/models",
                json={"model_name": name},
            )

        # Delete a subset by llm_id.
        subset = client.post(
            f"/api/llm/providers/{provider_id}/models/bulk-delete",
            json={"llm_ids": [f"{provider_id}:model-a", f"{provider_id}:model-b"]},
        )
        assert subset.status_code == 200
        assert [m["model_name"] for m in subset.json()["models"]] == ["model-c"]

        # Null clears everything that remains.
        cleared = client.post(
            f"/api/llm/providers/{provider_id}/models/bulk-delete",
            json={"llm_ids": None},
        )
        assert cleared.status_code == 200
        assert cleared.json()["models"] == []


def test_llm_provider_discovery_follows_openai_compatible_pagination(
    runtime_settings, monkeypatch
) -> None:
    provider_requests: list[httpx2.Request] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        if request.url.host != "openrouter.ai":
            return httpx2.Response(503)
        provider_requests.append(request)
        assert request.headers["authorization"] == "Bearer secret-key"
        if "after" not in request.url.params:
            return httpx2.Response(
                200,
                json={
                    "object": "list",
                    "data": [{"id": "openrouter/model-a", "context_length": 111}],
                    "has_more": True,
                    "last_id": "openrouter/model-a",
                },
            )
        assert request.url.params["after"] == "openrouter/model-a"
        return httpx2.Response(
            200,
            json={
                "object": "list",
                "data": [
                    {
                        "id": "openrouter/model-b",
                        "display_name": "OpenRouter Model B",
                        "context_length": 222,
                    }
                ],
                "has_more": False,
            },
        )

    real_async_client = httpx2.AsyncClient

    class MockAsyncClient(real_async_client):
        def __init__(self, *args, **kwargs):
            kwargs["transport"] = httpx2.MockTransport(handler)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(llm_clients_module.httpx2, "AsyncClient", MockAsyncClient)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        created = client.post(
            "/api/llm/providers",
            json={"kind": "openrouter", "api_key": "secret-key"},
        )
        discovered = client.post("/api/llm/providers/openrouter/discover-models")

    assert created.status_code == 200
    assert discovered.status_code == 200
    assert discovered.json()["models"] == [
        {
            "model_name": "openrouter/model-a",
            "display_name": "openrouter/model-a",
            "context_length": 111,
            "pricing": None,
        },
        {
            "model_name": "openrouter/model-b",
            "display_name": "OpenRouter Model B",
            "context_length": 222,
            "pricing": None,
        },
    ]
    assert [str(request.url) for request in provider_requests] == [
        "https://openrouter.ai/api/v1/models",
        "https://openrouter.ai/api/v1/models?after=openrouter%2Fmodel-a",
    ]


def test_ollama_discovery_enriches_context_from_model_details(
    runtime_settings, monkeypatch
) -> None:
    provider_requests: list[tuple[str, str]] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        provider_requests.append((request.method, request.url.path))
        if request.method == "GET" and request.url.path == "/api/tags":
            return httpx2.Response(
                200,
                json={"models": [{"name": "gemma3"}, {"name": "fallback-model"}]},
            )
        if request.method == "POST" and request.url.path == "/api/show":
            request_body = json.loads(request.content)
            if request_body["model"] == "gemma3":
                return httpx2.Response(
                    200,
                    json={"model_info": {"gemma3.context_length": 131_072}},
                )
            return httpx2.Response(404)
        return httpx2.Response(503)

    real_async_client = httpx2.AsyncClient

    class MockAsyncClient(real_async_client):
        def __init__(self, *args, **kwargs):
            kwargs["transport"] = httpx2.MockTransport(handler)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(llm_clients_module.httpx2, "AsyncClient", MockAsyncClient)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        created = client.post(
            "/api/llm/providers",
            json={"kind": "ollama", "base_url": "http://localhost:11434"},
        )
        provider_id = created.json()["id"]
        discovered = client.post(f"/api/llm/providers/{provider_id}/discover-models")

    assert created.status_code == 200
    assert discovered.status_code == 200
    assert discovered.json()["models"][0]["context_length"] == 131_072
    assert discovered.json()["models"][1]["context_length"] is None
    assert provider_requests.count(("POST", "/api/show")) == 2


def test_gateway_provider_is_readonly_and_visible(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert path == "/llm/v1/models"
        return {
            "data": [
                {
                    "id": "kimi-k2.6",
                    "display_name": "Kimi K2.6",
                    "context_length": 200_000,
                }
            ]
        }

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        providers = client.get("/api/llm/providers")
        delete_gateway = client.delete("/api/llm/providers/cairnly_gateway")

    assert providers.status_code == 200
    gateway = providers.json()[0]
    assert gateway["id"] == "cairnly_gateway"
    assert gateway["readonly"] is True
    assert gateway["runtime_managed"] is True
    assert gateway["models"][0]["readonly"] is True
    assert delete_gateway.status_code == 403


def test_store_proxy_preserves_gateway_unreachable_envelope(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        raise GatewayProxyError(
            status_code=503,
            code="gateway_unreachable",
            message="Could not reach the gateway.",
            method=method,
            url="https://cairnly-gateway.example.com/v1/store/mcp-servers",
        )

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/store/mcp-servers")

    assert response.status_code == 503
    body = response.json()
    assert body["code"] == "gateway_unreachable"
    assert body["message"] == "Could not reach the gateway."


def test_store_proxy_surfaces_confirmed_session_expiry(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        raise GatewayProxyError(
            status_code=401,
            code="session_expired",
            message="Your Cairnly session expired. Sign in again.",
            method=method,
            url="https://cairnly-gateway.example.com/v1/store/mcp-servers",
        )

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/store/mcp-servers")

    assert response.status_code == 401
    body = response.json()
    assert body["code"] == "session_expired"
    assert body["message"] == "Your Cairnly session expired. Sign in again."


def test_store_composer_resolve_uses_marketplace_catalog(runtime_settings, monkeypatch) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert method == "POST"
        assert path == "/v1/store/composer/resolve"
        assert json_body == {
            "harness_id": "cairnly",
            "mode": "edit",
            "llm_id": "llm-a",
            "incognito": False,
            "thinking_level": None,
            "extra_tool_server_ids": ["docs"],
            "disabled_mcp_server_ids": [],
            "enabled_runtime_default_mcp_server_ids": [],
            # Auto mode is part of what the composer resolves, so it travels with
            # the request even when it is off.
            "auto_mode": False,
        }
        return {
            "enabled_mcp_servers": [
                {"server_id": "docs", "display_name": "Docs"},
            ],
            "selected_llm": {
                "llm_id": "llm-a",
                "display_name": "LLM A",
                "context_length": 1000,
            },
            "request_params": {
                "llm_id": "llm-a",
                "extra_tool_server_ids": ["docs"],
            },
        }

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.post(
            "/api/store/composer/resolve",
            json={
                "mode": "edit",
                "llm_id": "llm-a",
                "extra_tool_server_ids": ["docs"],
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert [server["server_id"] for server in body["enabled_mcp_servers"]] == ["docs"]
    assert body["selected_llm"]["llm_id"] == "llm-a"
    assert body["selected_llm"]["display_name"] == "LLM A"
    assert body["selected_llm"]["context_length"] == 1000
    assert body["request_params"] == {
        "llm_id": "llm-a",
        "extra_tool_server_ids": ["docs"],
    }


def test_store_composer_resolve_can_disable_runtime_default_mcp(
    runtime_settings, monkeypatch
) -> None:
    _write_auth_user(runtime_settings)

    async def fake_request_json(self, *, method, path, gateway_url=None, json_body=None):
        assert method == "POST"
        assert path == "/v1/store/composer/resolve"
        assert json_body["disabled_mcp_server_ids"] == [MR_HUB_SERVER_ID]
        return {"enabled_mcp_servers": []}

    monkeypatch.setattr(GatewayProxy, "request_json", fake_request_json)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.post(
            "/api/store/composer/resolve",
            json={
                "mode": "edit",
                "llm_id": "llm-a",
                "extra_tool_server_ids": [],
                "disabled_mcp_server_ids": [MR_HUB_SERVER_ID],
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert body["enabled_mcp_servers"] == []


def test_runtime_routes_create_chat_and_patch_composer(runtime_settings, monkeypatch) -> None:
    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, composer_preferences, **_: object) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws_response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        )
        assert ws_response.status_code == 200
        workspace_id = ws_response.json()["workspace_id"]

        create_response = client.post(
            f"/api/workspaces/{workspace_id}/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-a",
                    "extra_tool_server_ids": ["docs"],
                },
                "client_context": {
                    "host_client": "cli",
                    "client_name": "cairnly-cli",
                    "platform": "darwin",
                    "shell": "/bin/zsh",
                },
            },
        )
        assert create_response.status_code == 200
        body = create_response.json()
        chat_id = body["chat_id"]
        assert body["client_context"]["host_client"] == "cli"
        # Path data must NOT be persisted on the chat row.
        extra = body["extra"]
        assert "scope" not in extra
        assert "cwd" not in extra
        assert "mcp_config_path" not in extra

        patch_response = client.patch(
            f"/api/workspaces/{workspace_id}/chats/{chat_id}",
            json={
                "composer_preferences": {
                    "mode": None,
                    "llm_id": "llm-b",
                    "incognito": True,
                    "extra_tool_server_ids": ["browser"],
                }
            },
        )
        assert patch_response.status_code == 200
        assert patch_response.json()["composer_preferences"] == {
            "harness_id": "cairnly",
            "mode": None,
            "llm_id": "llm-b",
            "incognito": True,
            "extra_tool_server_ids": ["browser"],
            "disabled_mcp_server_ids": [],
            "enabled_runtime_default_mcp_server_ids": [],
            # Auto mode is part of what the composer resolves, so it travels with
            # the request even when it is off.
            "auto_mode": False,
            "thinking_level": None,
        }


def test_patch_composer_lets_live_agent_skip_unchanged_preferences(
    runtime_settings, monkeypatch
) -> None:
    """A composer PATCH hands the STORED preferences to the live agent's
    change check instead of invalidating it outright — the composer re-saves
    unchanged preferences routinely, and each used to discard a warm agent."""
    from unittest.mock import MagicMock

    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, composer_preferences, **_: object) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        workspace_id = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        ).json()["workspace_id"]
        chat_id = client.post(
            f"/api/workspaces/{workspace_id}/chats",
            json={"composer_preferences": {"mode": "edit", "llm_id": "llm-a"}},
        ).json()["chat_id"]

        live_agent = MagicMock()
        manager = app.other_asgi_app.state.manager
        monkeypatch.setattr(
            manager.chat_agents, "get", lambda cid: live_agent if cid == chat_id else None
        )

        # Title-only PATCH: preferences untouched, nothing to check.
        client.patch(f"/api/workspaces/{workspace_id}/chats/{chat_id}", json={"title": "T"})
        live_agent.invalidate_for_preferences.assert_not_called()

        response = client.patch(
            f"/api/workspaces/{workspace_id}/chats/{chat_id}",
            json={"composer_preferences": {"mode": "edit", "llm_id": "llm-a"}},
        )

    assert response.status_code == 200
    live_agent.invalidate.assert_not_called()
    live_agent.invalidate_for_preferences.assert_called_once()
    (stored,), _ = live_agent.invalidate_for_preferences.call_args
    assert stored["mode"] == "edit"
    assert stored["llm_id"] == "llm-a"


def test_dispose_workspace_preserves_records_and_closes_live_resources(
    runtime_settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Disposal is runtime cleanup, not durable workspace/chat deletion."""
    from local_runtime.workspace.workspace import Workspace

    workspace_closes: list[str] = []

    async def fake_workspace_initialize(_workspace: Workspace) -> None:
        return None

    async def fake_workspace_close(workspace: Workspace) -> None:
        workspace_closes.append(workspace.workspace_id)

    monkeypatch.setattr(Workspace, "initialize", fake_workspace_initialize)
    monkeypatch.setattr(Workspace, "close", fake_workspace_close)

    async def fake_resolve(
        self,
        composer_preferences,
        **_: object,
    ) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)
    app = create_runtime_app(runtime_settings)

    class _LiveChatAgent:
        def __init__(self, chat_id: str, workspace_id: str) -> None:
            self.chat_id = chat_id
            self.workspace_id = workspace_id
            self.closed = 0
            self.stopped_state_persisted = False
            self.current_turn_task: asyncio.Task[None] | None = None

        def start_turn(self) -> None:
            async def run_turn() -> None:
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    # Model the real turn's cancellation path persisting its
                    # terminal stopped state before the workspace is released.
                    self.stopped_state_persisted = True
                    raise

            self.current_turn_task = asyncio.create_task(run_turn())

        async def request_stop(self) -> bool:
            task = self.current_turn_task
            if task is None or task.done():
                return False
            task.cancel()
            return True

        async def close(self) -> None:
            assert self.current_turn_task is None or self.current_turn_task.done()
            self.closed += 1

    with TestClient(app) as client:
        workspace_response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        )
        assert workspace_response.status_code == 200
        workspace_id = workspace_response.json()["workspace_id"]

        chat_response = client.post(
            f"/api/workspaces/{workspace_id}/chats",
            json={
                "title": "Durable chat",
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-a",
                    "extra_tool_server_ids": [],
                },
            },
        )
        assert chat_response.status_code == 200
        chat_id = chat_response.json()["chat_id"]

        manager = app.other_asgi_app.state.manager
        agent = _LiveChatAgent(chat_id, workspace_id)

        async def seed_live_resources() -> None:
            await manager.workspace_registry.get_or_create(
                workspace_id=workspace_id,
                workspace_root=runtime_settings.default_cwd,
                gateway_url=runtime_settings.api_gateway_url,
            )

            async def agent_factory() -> _LiveChatAgent:
                return agent

            await manager.chat_agents.get_or_create(chat_id, agent_factory)
            agent.start_turn()
            await asyncio.sleep(0)

        assert client.portal is not None
        client.portal.call(seed_live_resources)
        assert manager.workspace_registry.active_workspace_ids() == [workspace_id]
        assert manager.chat_agents.active_chat_ids() == [chat_id]

        confirmation_response = client.post(
            f"/api/workspaces/{workspace_id}/dispose",
            json={"force": False},
        )

        assert confirmation_response.status_code == 200
        assert confirmation_response.json() == {
            "status": "requires_confirmation",
            "reason": "active_agents",
            "active_agent_count": 1,
        }
        assert manager.workspace_registry.active_workspace_ids() == [workspace_id]
        assert manager.chat_agents.active_chat_ids() == [chat_id]
        assert agent.closed == 0
        assert agent.stopped_state_persisted is False
        assert workspace_closes == []

        dispose_response = client.post(
            f"/api/workspaces/{workspace_id}/dispose",
            json={"force": True},
        )

        assert dispose_response.status_code == 200
        assert dispose_response.json() == {
            "status": "disposed",
            "reason": None,
            "active_agent_count": 0,
        }
        assert manager.workspace_registry.active_workspace_ids() == []
        assert manager.chat_agents.active_chat_ids() == []
        assert agent.closed == 1
        assert agent.stopped_state_persisted is True
        assert workspace_closes == [workspace_id]

        # Runtime registration and chat history remain available after live
        # agents, watchers, and MCP resources have been torn down.
        stored_workspace = client.get(f"/api/workspaces/{workspace_id}")
        stored_chat = client.get(f"/api/workspaces/{workspace_id}/chats/{chat_id}")
        stored_chats = client.get(f"/api/workspaces/{workspace_id}/chats")

        assert stored_workspace.status_code == 200
        assert stored_workspace.json()["workspace_id"] == workspace_id
        assert stored_workspace.json()["workspace_root"] == str(
            runtime_settings.default_cwd.resolve()
        )
        assert stored_chat.status_code == 200
        assert stored_chat.json()["chat_id"] == chat_id
        assert stored_chat.json()["title"] == "Durable chat"
        assert [chat["chat_id"] for chat in stored_chats.json()] == [chat_id]




def test_chatlifecycle_endpoint_returns_latest_snapshot(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, composer_preferences, **_: object) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        ).json()["workspace_id"]
        chat_id = client.post(
            f"/api/workspaces/{ws}/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-x",
                    "extra_tool_server_ids": [],
                },
            },
        ).json()["chat_id"]

        response = client.get(f"/api/workspaces/{ws}/chats/{chat_id}/lifecycle")
        missing = client.get(f"/api/workspaces/{ws}/chats/missing/lifecycle")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {
        "chat_id",
        "state",
        "last_event",
        "previous_state",
        "sequence",
        "updated_at",
    }
    assert body["chat_id"] == chat_id
    assert body["state"] == "unbuilt"
    assert body["last_event"] is None
    assert body["sequence"] == 0
    assert missing.status_code == 404


def test_runtime_filesystem_browse_route_removed(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post("/api/filesystem/browse", json={"path": "~"})
    assert response.status_code == 404


def test_chat_summary_carries_cumulative_usage_from_meta_json(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Chat lifetime usage stays in meta; active context comes from segment."""
    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, prefs, **_: object):
        return _normalized_payload(prefs)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        ).json()["workspace_id"]
        chat = client.post(
            f"/api/workspaces/{ws}/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-x",
                    "extra_tool_server_ids": [],
                },
            },
        ).json()
        chat_id = chat["chat_id"]

        # Fresh chat: no turns yet, but the new active segment has an
        # explicit zero-token context so the desktop can render an empty ring.
        fresh = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert fresh["cumulative_usage"] is None
        assert fresh["context_tokens_estimate"] == 0

        # Simulate a turn writing meta.json directly.
        from local_runtime.persistence.chat.chat_metadata import (
            ChatMetadataFileStore as ChatMetaStore,
        )

        meta_store = ChatMetaStore(data_root=runtime_settings.resolved_data_dir)
        meta_store.record_turn(
            workspace_id=ws,
            chat_id=chat_id,
            llm_id="llm-x",
            harness_mode="edit",
            usage={"input_tokens": 1234, "output_tokens": 567, "total_tokens": 1801,
                   "cache_read_tokens": 600, "cache_write_tokens": 100},
            finish_reason="stop",
        )

        again = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert again["cumulative_usage"] == {
            "input_tokens": 1234,
            "output_tokens": 567,
            "total_tokens": 1801,
            "cache_read_tokens": 600,
            "cache_write_tokens": 100,
        }
        assert again["context_tokens_estimate"] == 0

        async def update_segment_context() -> None:
            engine = await create_engine(runtime_settings.db_path)
            try:
                sessionmaker = create_session_factory(engine)
                store = MessageStore(
                    data_root=runtime_settings.resolved_data_dir,
                    sessionmaker=sessionmaker,
                )
                await store.update_latest_segment_context(
                    chat_id=chat_id,
                    tokens=2048,
                    context_window=32000,
                    llm_id="llm-x",
                    harness_mode="edit",
                    source="usage",
                )
            finally:
                await engine.dispose()

        asyncio.run(update_segment_context())

        with_segment_context = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert with_segment_context["context_tokens_estimate"] == 2048
        assert with_segment_context["cumulative_usage"]["total_tokens"] == 1801


def test_chat_summary_does_not_backfill_empty_segment_context_on_load(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, prefs, **_: object):
        return _normalized_payload(prefs)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        ).json()["workspace_id"]
        chat_id = client.post(
            f"/api/workspaces/{ws}/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-x",
                    "extra_tool_server_ids": [],
                },
            },
        ).json()["chat_id"]

        async def append_history_without_context() -> None:
            engine = await create_engine(runtime_settings.db_path)
            try:
                sessionmaker = create_session_factory(engine)
                store = MessageStore(
                    data_root=runtime_settings.resolved_data_dir,
                    sessionmaker=sessionmaker,
                )
                await store.append_user_turn(
                    workspace_id=ws,
                    chat_id=chat_id,
                    content="estimate this latest segment",
                )
                async with engine.begin() as conn:
                    await conn.execute(
                        text(
                            "UPDATE chat_segment SET context_info = NULL WHERE chat_id = :chat_id"
                        ),
                        {"chat_id": chat_id},
                    )
            finally:
                await engine.dispose()

        asyncio.run(append_history_without_context())

        summary = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert summary["cumulative_usage"] is None
        assert summary["context_tokens_estimate"] is None


def test_health_route_exposes_runtime_version(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(health_routes, "get_runtime_version", lambda: "0.2.0")
    monkeypatch.setattr(gateway_health, "_gateway_reachable", False)
    monkeypatch.setattr(gateway_health, "_connectivity_status", None)
    monkeypatch.setattr(runtime_main, "start_gateway_health_check", lambda **_kwargs: None)
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        app.other_asgi_app.state.network_probe = SimpleNamespace(gateway_reachable=False)
        response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["version"] == "0.2.0"
    assert response.json()["api_version"] == health_routes.RUNTIME_API_VERSION
    assert response.json()["gateway_reachable"] is False
    assert response.json()["connectivity"] == {
        "observed": {
            "network_link_available": None,
            "internet_reachable": None,
            "auth_reachable": None,
            "gateway_reachable": None,
            "reasons": {},
            "latency_ms": {},
            "checked_at": None,
        },
        "effective": {
            "network_link_available": None,
            "internet_reachable": None,
            "auth_reachable": None,
            "gateway_reachable": None,
            "reasons": {},
            "latency_ms": {},
            "checked_at": None,
        },
    }
    assert response.json()["scope_user_id"] is None
    assert "active_work" not in response.json()


def test_runtime_activity_is_authenticated_and_separate_from_health(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")
    with TestClient(app) as client:
        health_response = client.get("/health")
        unauthorized_response = client.get("/api/runtime/activity")
        activity_response = client.get(
            "/api/runtime/activity",
            headers={"Authorization": "Bearer runtime-token"},
        )

    assert health_response.status_code == 200
    assert "active_work" not in health_response.json()
    assert unauthorized_response.status_code == 401
    assert activity_response.status_code == 200
    assert activity_response.json() == {
        "active": False,
        "turns": 0,
        "background_tasks": 0,
        "waiting_for_input": 0,
        "running_chats": [],
        "waiting_for_input_chats": [],
    }


@pytest.mark.asyncio
async def test_runtime_activity_keeps_waiting_for_input_work_active() -> None:
    manager = SimpleNamespace(
        active_turn_count=lambda: 0,
        running_background_task_count=lambda: 0,
        activity_chat_items=AsyncMock(return_value=([], [{"chat_id": "waiting"}])),
    )

    activity = await health_routes.runtime_activity(manager)

    assert activity["active"] is True
    assert activity["waiting_for_input"] == 1


def test_health_recheck_route_forces_fresh_gateway_probe(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    async def refresh(*, include_diagnostics: bool = False) -> bool:
        nonlocal calls
        assert include_diagnostics is True
        calls += 1
        return True

    monkeypatch.setattr(health_routes, "refresh_gateway_health", refresh)
    monkeypatch.setattr(gateway_health, "_connectivity_status", None)
    monkeypatch.setattr(runtime_main, "start_gateway_health_check", lambda **_kwargs: None)
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        app.other_asgi_app.state.network_probe = SimpleNamespace(gateway_reachable=True)
        response = client.post("/health/recheck")

    assert response.status_code == 200
    assert response.json() == {
        "gateway_reachable": True,
        "connectivity": {
            "observed": {
                "network_link_available": None,
                "internet_reachable": None,
                "auth_reachable": None,
                "gateway_reachable": None,
                "reasons": {},
                "latency_ms": {},
                "checked_at": None,
            },
            "effective": {
                "network_link_available": None,
                "internet_reachable": None,
                "auth_reachable": None,
                "gateway_reachable": None,
                "reasons": {},
                "latency_ms": {},
                "checked_at": None,
            },
        },
    }
    assert calls == 1


def test_client_version_mismatch_returns_structured_error(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_compat, "get_runtime_version", lambda: "0.2.5")
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
            headers={
                "Origin": "http://localhost:5173",
                "X-Cairnly-Client-Name": "desktop",
                "X-Cairnly-Client-Version": "0.2.4",
            },
        )
    assert response.status_code == 409
    assert response.headers["access-control-allow-origin"] == "*"
    assert response.json() == {
        "error": "client_version_incompatible",
        "client": "desktop",
        "client_version": "0.2.4",
        "runtime_version": "0.2.5",
        "required": "0.2.5",
        "message": "Your Cairnly desktop app is out of date. Update to continue.",
    }


def test_runtime_shutdown_is_exempt_from_version_middleware(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_compat, "get_runtime_version", lambda: "0.2.5")
    # No server is registered under TestClient, so the shutdown route no-ops
    # (flips should_exit on a None holder) and just returns {"ok": True}.
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/runtime/shutdown",
            headers={
                "X-Cairnly-Client-Name": "desktop",
                "X-Cairnly-Client-Version": "0.2.4",
            },
        )

    assert response.status_code == 200
    assert response.json() == {"ok": True}


def test_runtime_cors_preflight_allows_vite_renderer(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.options(
            "/api/workspaces/ws_test/chats",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-cairnly-client-name,x-cairnly-client-version",
            },
        )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
    assert "GET" in response.headers["access-control-allow-methods"]


def test_client_version_match_allows_request(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_compat, "get_runtime_version", lambda: "0.2.5")
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
            headers={
                "X-Cairnly-Client-Name": "desktop",
                "X-Cairnly-Client-Version": "0.2.5",
            },
        )
    assert response.status_code == 200


def test_client_version_match_accepts_python_normalized_beta(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_compat, "get_runtime_version", lambda: "26.515.0b1")
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
            headers={
                "X-Cairnly-Client-Name": "desktop",
                "X-Cairnly-Client-Version": "26.515.0-beta.1",
            },
        )
    assert response.status_code == 200


def test_client_variant_mismatch_returns_structured_error(
    runtime_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_compat, "get_runtime_version", lambda: "0.2.5")
    monkeypatch.setitem(client_compat.VARIANT, "variant", "prod")
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
            headers={
                "X-Cairnly-Client-Name": "desktop",
                "X-Cairnly-Client-Version": "0.2.5",
                "X-Cairnly-Client-Variant": "beta",
            },
        )
    assert response.status_code == 409
    assert response.json()["error"] == "client_variant_incompatible"
    assert response.json()["runtime_variant"] == "prod"


def test_runtime_too_old_for_data_serves_structured_unhealthy_status(
    runtime_settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "local_runtime.persistence.sql.data_meta.get_runtime_version", lambda: "0.1.0"
    )
    write_data_meta(
        runtime_settings.db_path,
        minimum_runtime_version="0.2.0",
        runtime_version="0.2.0",
    )
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        ready = client.get("/ready")
        response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(runtime_settings.default_cwd)},
        )

    assert ready.status_code == 503
    assert ready.json()["code"] == "runtime_too_old_for_data"
    assert response.status_code == 503
    assert response.json()["code"] == "runtime_too_old_for_data"


def test_data_meta_orders_stable_after_same_date_beta(runtime_settings) -> None:
    write_data_meta(
        runtime_settings.db_path,
        minimum_runtime_version="26.515.0",
        runtime_version="26.515.0",
    )

    with pytest.raises(RuntimeTooOldForDataError):
        assert_runtime_can_open_data(
            runtime_settings.db_path,
            runtime_version="26.515.0-beta.2",
        )

    with pytest.raises(RuntimeTooOldForDataError):
        assert_runtime_can_open_data(
            runtime_settings.db_path,
            runtime_version="26.515.0b1",
        )

    assert_runtime_can_open_data(runtime_settings.db_path, runtime_version="26.515.0")
    assert_runtime_can_open_data(runtime_settings.db_path, runtime_version="26.516.0-beta.1")


def test_data_meta_runtime_touch_does_not_raise_compatibility_floor(runtime_settings) -> None:
    first = write_data_meta(
        runtime_settings.db_path,
        minimum_runtime_version="26.626.0-beta.16",
        runtime_version="26.626.0-beta.16",
    )
    assert first.minimum_runtime_version == "26.626.0-beta.16"

    updated = write_data_meta(
        runtime_settings.db_path,
        runtime_version="26.703.0-beta.626060527",
    )

    assert updated.schema_version == DATA_META_SCHEMA_VERSION
    assert updated.minimum_runtime_version == "26.626.0-beta.16"
    assert updated.last_migrated_by_runtime == "26.703.0-beta.626060527"
    assert_runtime_can_open_data(
        runtime_settings.db_path,
        runtime_version="26.626.0-beta.16",
    )


def test_data_meta_v1_runtime_floor_is_lowered_to_schema_floor(runtime_settings) -> None:
    meta_path = runtime_settings.db_path.parent / "data-meta.json"
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    meta_path.write_text(
        "\n".join(
            [
                "{",
                '  "last_migrated_by_runtime": "26.703.0-beta.626060527",',
                '  "minimum_runtime_version": "26.703.0-beta.626060527",',
                '  "schema_version": 1,',
                '  "updated_at": "2026-06-30T03:29:59.359744+00:00"',
                "}",
                "",
            ]
        ),
        encoding="utf-8",
    )

    assert_runtime_can_open_data(
        runtime_settings.db_path,
        runtime_version="26.626.0-beta.16",
    )

    updated = write_data_meta(
        runtime_settings.db_path,
        runtime_version="26.703.0-beta.626060528",
    )

    assert updated.schema_version == DATA_META_SCHEMA_VERSION
    assert updated.minimum_runtime_version == DATA_COMPATIBILITY_MINIMUM_RUNTIME_VERSION
    assert read_data_meta(runtime_settings.db_path) == updated
    assert_runtime_can_open_data(
        runtime_settings.db_path,
        runtime_version="26.626.0-beta.16",
    )


def test_chats_filter_by_workspace_id(runtime_settings, monkeypatch) -> None:
    """Each workspace's chats are scoped by workspace_id (the URL path param)."""
    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, composer_preferences, **_: object) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws_a = client.post(
            "/api/workspaces",
            json={"workspace_root": str(Path(runtime_settings.default_cwd) / "a")},
        ).json()["workspace_id"]
        ws_b = client.post(
            "/api/workspaces",
            json={"workspace_root": str(Path(runtime_settings.default_cwd) / "b")},
        ).json()["workspace_id"]

        prefs = {
            "composer_preferences": {
                "mode": "edit",
                "llm_id": "llm-a",
                "extra_tool_server_ids": [],
            },
            "title": "first",
        }
        client.post(f"/api/workspaces/{ws_a}/chats", json=prefs)
        client.post(f"/api/workspaces/{ws_b}/chats", json={**prefs, "title": "second"})

        a_chats = client.get(f"/api/workspaces/{ws_a}/chats").json()
        b_chats = client.get(f"/api/workspaces/{ws_b}/chats").json()
        assert {c["title"] for c in a_chats} == {"first"}
        assert {c["title"] for c in b_chats} == {"second"}


def _all_chats_client(runtime_settings, monkeypatch):
    """A runtime client whose chats resolve composer preferences offline."""

    async def fake_resolve(self, composer_preferences, **_: object) -> dict[str, object]:
        return _normalized_payload(composer_preferences)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)
    return TestClient(create_runtime_app(runtime_settings))


def _create_workspace(client: TestClient, runtime_settings, name: str) -> str:
    return client.post(
        "/api/workspaces",
        json={"workspace_root": str(Path(runtime_settings.default_cwd) / name)},
    ).json()["workspace_id"]


def _create_chat(client: TestClient, workspace_id: str, title: str | None) -> str:
    body: dict[str, object] = {
        "composer_preferences": {"mode": "edit", "llm_id": "llm-a", "extra_tool_server_ids": []},
    }
    if title is not None:
        body["title"] = title
    return client.post(f"/api/workspaces/{workspace_id}/chats", json=body).json()["chat_id"]


def test_prompt_suggestion_route_answers_for_its_workspace_chats(runtime_settings, monkeypatch) -> None:
    """POST .../prompt-suggestion names a reply: none until it has finished;
    another workspace's chat is refused, an unknown one is not found, and a
    failed call answers 503 so the client can ask again."""
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws_a = _create_workspace(client, runtime_settings, "a")
        ws_b = _create_workspace(client, runtime_settings, "b")
        chat = _create_chat(client, ws_a, "fresh")
        reply = {"message_id": "a-1"}

        response = client.post(f"/api/workspaces/{ws_a}/chats/{chat}/prompt-suggestion", json=reply)
        assert response.status_code == 200
        assert response.json() == {"message_id": "a-1", "prompt": None}

        assert client.post(f"/api/workspaces/{ws_a}/chats/{chat}/prompt-suggestion").status_code == 422
        assert client.post(f"/api/workspaces/{ws_b}/chats/{chat}/prompt-suggestion", json=reply).status_code == 403
        assert (
            client.post(f"/api/workspaces/{ws_a}/chats/chat_missing/prompt-suggestion", json=reply).status_code
            == 404
        )

        async def unavailable(_chat_id: str, _message_id: str) -> None:
            raise SuggestionUnavailable(_chat_id)

        monkeypatch.setattr(client.app.other_asgi_app.state.manager.prompt_suggester, "suggest", unavailable)
        response = client.post(f"/api/workspaces/{ws_a}/chats/{chat}/prompt-suggestion", json=reply)
        assert response.status_code == 503


def test_all_chats_span_workspaces_pinned_first(runtime_settings, monkeypatch) -> None:
    """GET /api/chats lists every workspace's chats, pinned first and then by
    last activity, each naming its workspace; archived chats drop out."""
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws_a = _create_workspace(client, runtime_settings, "a")
        ws_b = _create_workspace(client, runtime_settings, "b")

        oldest = _create_chat(client, ws_a, "oldest")
        middle = _create_chat(client, ws_b, "middle")
        client.patch(f"/api/workspaces/{ws_a}/chats/{oldest}", json={"is_pinned": True})
        _create_chat(client, ws_a, "newest")
        # Saving the same title still counts as activity, after "newest".
        client.patch(f"/api/workspaces/{ws_b}/chats/{middle}", json={"title": "middle"})
        archived = _create_chat(client, ws_b, "archived")
        client.delete(f"/api/workspaces/{ws_b}/chats/{archived}")

        response = client.get("/api/chats")

        assert response.status_code == 200
        assert [(c["title"], c["workspace_id"], c["is_pinned"]) for c in response.json()] == [
            ("oldest", ws_a, True),
            ("middle", ws_b, False),
            ("newest", ws_a, False),
        ]


def test_marking_a_chat_done_is_not_activity(runtime_settings, monkeypatch) -> None:
    """PATCH ``done`` stamps ``extra.done_at`` without moving ``updated_at``, so
    the chat keeps its place; later activity moves ``updated_at`` past it, and
    ``done: false`` clears it."""
    from datetime import datetime

    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws = _create_workspace(client, runtime_settings, "a")
        older = _create_chat(client, ws, "older")
        _create_chat(client, ws, "newer")
        before = {c["chat_id"]: c for c in client.get("/api/chats").json()}

        done = client.patch(f"/api/workspaces/{ws}/chats/{older}", json={"done": True})

        assert done.status_code == 200
        marked = done.json()
        assert marked["updated_at"] == before[older]["updated_at"]
        assert datetime.fromisoformat(marked["extra"]["done_at"]) >= datetime.fromisoformat(marked["updated_at"])
        assert [c["title"] for c in client.get("/api/chats").json()] == ["newer", "older"]

        renamed = client.patch(f"/api/workspaces/{ws}/chats/{older}", json={"title": "older again"}).json()
        assert datetime.fromisoformat(renamed["updated_at"]) > datetime.fromisoformat(renamed["extra"]["done_at"])

        undone = client.patch(f"/api/workspaces/{ws}/chats/{older}", json={"done": False}).json()
        assert undone["extra"]["done_at"] is None
        assert client.patch(f"/api/workspaces/{ws}/chats/missing", json={"done": True}).status_code == 404


def test_all_chats_filter_sort_and_page(runtime_settings, monkeypatch) -> None:
    """``workspace_id`` keeps to the given workspaces, ``sort`` orders by
    creation or by title (case-insensitive, untitled as "New chat"), and
    ``limit``/``offset`` pages never overlap."""
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws_a = _create_workspace(client, runtime_settings, "a")
        ws_b = _create_workspace(client, runtime_settings, "b")
        ws_c = _create_workspace(client, runtime_settings, "c")
        _create_chat(client, ws_a, "Banana")
        _create_chat(client, ws_b, "zebra")
        _create_chat(client, ws_c, None)
        _create_chat(client, ws_a, "apple")
        _create_chat(client, ws_b, "cherry")

        def titles(query: str) -> list[str | None]:
            response = client.get(f"/api/chats?{query}")
            assert response.status_code == 200, response.text
            return [chat["title"] for chat in response.json()]

        assert titles("sort=name") == ["apple", "Banana", "cherry", None, "zebra"]
        assert titles("sort=created") == ["cherry", "apple", None, "zebra", "Banana"]
        assert titles(f"workspace_id={ws_a}&workspace_id={ws_c}") == ["apple", None, "Banana"]
        assert titles("sort=name&limit=2") == ["apple", "Banana"]
        assert titles("sort=name&limit=2&offset=2") == ["cherry", None]
        assert titles("sort=name&limit=2&offset=4") == ["zebra"]


def test_all_chats_reject_unknown_sort_and_empty_page(runtime_settings, monkeypatch) -> None:
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        assert client.get("/api/chats?sort=size").status_code == 422
        assert client.get("/api/chats?limit=0").status_code == 422


def _chat_folder(runtime_settings, workspace_id: str, chat_id: str) -> Path:
    return runtime_settings.resolved_data_dir / "workspaces" / workspace_id / "chats" / chat_id


def test_archived_chat_keeps_its_conversation_and_comes_back(runtime_settings, monkeypatch) -> None:
    """Archiving hides a chat but keeps its conversation; restoring brings it
    back as it was, into the lists again and out of the recycle bin."""
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws = _create_workspace(client, runtime_settings, "a")
        chat_id = _create_chat(client, ws, "Keep me")
        segment = _chat_folder(runtime_settings, ws, chat_id) / "segment-000.jsonl"
        segment.write_text('{"kind": "marker"}\n')

        assert client.delete(f"/api/workspaces/{ws}/chats/{chat_id}").status_code == 200
        assert client.get(f"/api/workspaces/{ws}/chats").json() == []
        assert segment.read_text() == '{"kind": "marker"}\n'
        binned = client.get("/api/chats/archived").json()
        assert [(c["chat_id"], c["workspace_id"], c["status"]) for c in binned] == [
            (chat_id, ws, "archived")
        ]

        restored = client.post(f"/api/workspaces/{ws}/chats/{chat_id}/restore")

        assert restored.status_code == 200
        assert restored.json()["status"] == "active"
        assert [c["title"] for c in client.get(f"/api/workspaces/{ws}/chats").json()] == ["Keep me"]
        assert client.get("/api/chats/archived").json() == []
        assert segment.read_text() == '{"kind": "marker"}\n'
        # Restoring a live chat changes nothing.
        assert client.post(f"/api/workspaces/{ws}/chats/{chat_id}/restore").json()["status"] == "active"


def test_recycle_bin_lists_restorable_chats_newest_first(runtime_settings, monkeypatch) -> None:
    """The bin holds archived chats, the latest archived first, kept to the
    given workspaces; one archived before conversations were kept is left out."""
    import sqlite3

    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws_a = _create_workspace(client, runtime_settings, "a")
        ws_b = _create_workspace(client, runtime_settings, "b")
        first = _create_chat(client, ws_a, "first")
        second = _create_chat(client, ws_b, "second")
        legacy = _create_chat(client, ws_a, "legacy")
        _create_chat(client, ws_a, "live")
        for workspace_id, chat_id in ((ws_a, first), (ws_b, second), (ws_a, legacy)):
            client.delete(f"/api/workspaces/{workspace_id}/chats/{chat_id}")
        # How archiving used to leave a chat: the row, and no conversation.
        with sqlite3.connect(runtime_settings.db_path) as db:
            db.execute("DELETE FROM chat_segment WHERE chat_id = ?", (legacy,))

        def titles(query: str = "") -> list[str]:
            response = client.get(f"/api/chats/archived{query}")
            assert response.status_code == 200, response.text
            return [chat["title"] for chat in response.json()]

        assert titles() == ["second", "first"]
        assert titles(f"?workspace_id={ws_a}") == ["first"]
        assert titles("?limit=1&offset=1") == ["first"]


def test_only_an_archived_chat_can_be_deleted_for_good(runtime_settings, monkeypatch) -> None:
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws = _create_workspace(client, runtime_settings, "a")
        other = _create_workspace(client, runtime_settings, "b")
        chat_id = _create_chat(client, ws, "Doomed")
        folder = _chat_folder(runtime_settings, ws, chat_id)

        assert client.post(f"/api/workspaces/{ws}/chats/{chat_id}/purge").status_code == 409
        assert folder.exists()
        client.delete(f"/api/workspaces/{ws}/chats/{chat_id}")
        assert client.post(f"/api/workspaces/{other}/chats/{chat_id}/purge").status_code == 403

        assert client.post(f"/api/workspaces/{ws}/chats/{chat_id}/purge").status_code == 204

        assert not folder.exists()
        assert client.get("/api/chats/archived").json() == []
        assert client.post(f"/api/workspaces/{ws}/chats/{chat_id}/restore").status_code == 404


def test_emptying_the_recycle_bin_keeps_to_the_given_workspaces(runtime_settings, monkeypatch) -> None:
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws_a = _create_workspace(client, runtime_settings, "a")
        ws_b = _create_workspace(client, runtime_settings, "b")
        gone = [_create_chat(client, ws_a, "a1"), _create_chat(client, ws_a, "a2")]
        kept = _create_chat(client, ws_b, "b1")
        live = _create_chat(client, ws_a, "live")
        for chat_id in gone:
            client.delete(f"/api/workspaces/{ws_a}/chats/{chat_id}")
        client.delete(f"/api/workspaces/{ws_b}/chats/{kept}")

        response = client.post("/api/chats/archived/purge", json={"workspace_ids": [ws_a]})

        assert response.status_code == 200
        assert response.json() == {"purged": 2}
        assert [c["chat_id"] for c in client.get("/api/chats/archived").json()] == [kept]
        assert [c["chat_id"] for c in client.get(f"/api/workspaces/{ws_a}/chats").json()] == [live]
        assert all(not _chat_folder(runtime_settings, ws_a, chat_id).exists() for chat_id in gone)


def test_deleting_a_workspace_removes_what_the_runtime_kept_for_it(runtime_settings, monkeypatch) -> None:
    project = Path(runtime_settings.default_cwd) / "a"
    project.mkdir()
    (project / "notes.md").write_text("mine")
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        ws = _create_workspace(client, runtime_settings, "a")
        chat_id = _create_chat(client, ws, "In the project")
        folder = runtime_settings.resolved_data_dir / "workspaces" / ws
        assert _chat_folder(runtime_settings, ws, chat_id).exists()

        assert client.delete(f"/api/workspaces/{ws}").status_code == 204

        assert not folder.exists()
        assert client.get(f"/api/chats?workspace_id={ws}").json() == []
        # The project folder itself is the user's, and stays.
        assert (project / "notes.md").read_text() == "mine"


def test_recycle_bin_leaves_out_the_runtimes_internal_chats(runtime_settings, monkeypatch) -> None:
    """The daily brief keeps its own chat archived in an internal workspace:
    the bin neither lists it nor empties it, even asked for everything."""
    with _all_chats_client(runtime_settings, monkeypatch) as client:
        internal = client.post(
            "/api/workspaces",
            json={
                "workspace_root": str(Path(runtime_settings.default_cwd) / "brief"),
                "workspace_key": "cairnly-internal:daily-brief",
            },
        ).json()["workspace_id"]
        ws = _create_workspace(client, runtime_settings, "a")
        brief = _create_chat(client, internal, "Daily brief")
        mine = _create_chat(client, ws, "Mine")
        client.delete(f"/api/workspaces/{internal}/chats/{brief}")
        client.delete(f"/api/workspaces/{ws}/chats/{mine}")

        assert [c["chat_id"] for c in client.get("/api/chats/archived").json()] == [mine]
        assert client.post("/api/chats/archived/purge").json() == {"purged": 1}
        assert _chat_folder(runtime_settings, internal, brief).exists()
        kept = client.get(f"/api/workspaces/{internal}/chats/{brief}")
        assert kept.status_code == 200
        assert kept.json()["status"] == "archived"
