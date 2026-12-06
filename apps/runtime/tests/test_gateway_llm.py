from __future__ import annotations

import time
from typing import Any

import local_runtime.llm.registry as llm_registry_module
import local_runtime.llm.registry_models as llm_registry_models_module
import pytest
from local_runtime.gateway.llm import StreamingOpenAIChatModel
from local_runtime.llm.presets import provider_preset_catalog_json, provider_presets_by_kind
from local_runtime.llm.profiles import profile_value
from local_runtime.llm.registry import DEFAULT_CONTEXT_WINDOW, LlmRegistry
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderCreateRequest


class _Auth:
    async def get_authenticated_user(self):
        return {"id": "test-user", "email": "test@example.com"}

    async def load_access_token(self) -> str:
        return "test-session"

    async def force_refresh_access_token(self) -> None:
        return None

    async def clear_auth_payload(self) -> None:
        return None


class _Gateway:
    def __init__(self, responses: list[object]) -> None:
        self._responses = list(responses)
        self.calls: list[str] = []

    async def request_json(
        self,
        *,
        method: str,
        path: str,
        gateway_url: str | None = None,
        json_body: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> Any:
        assert method == "GET"
        assert path in {"/llm/v1/models", "/v1/store/llm/incognito-models"}
        assert gateway_url is None
        assert json_body is None
        self.calls.append(path)
        response = self._responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


def _catalog(
    context_length: int = 200_000,
    *,
    supports_image_input: bool = True,
    supports_document_input: bool = False,
    supports_multiple_system_messages: bool = True,
) -> dict[str, Any]:
    return {
        "object": "list",
        "data": [
            {
                "id": "kimi-k2.6",
                "display_name": "Kimi K2.6",
                "context_length": context_length,
                "supports_image_input": supports_image_input,
                "supports_document_input": supports_document_input,
                "supports_multiple_system_messages": supports_multiple_system_messages,
            }
        ],
    }


def _registry(runtime_settings, gateway: _Gateway) -> LlmRegistry:
    registry = LlmRegistry(settings=runtime_settings, gateway=gateway, auth=_Auth())
    registry._provider_preset_payload_cache = provider_preset_catalog_json()
    registry._provider_presets_by_kind_cache = provider_presets_by_kind()
    registry._provider_preset_cache_expires_at = time.monotonic() + 3600
    registry._pricing_map_cache = None
    registry._pricing_map_loaded = True
    registry._pricing_map_cache_expires_at = time.monotonic() + 3600
    return registry


@pytest.mark.asyncio
@pytest.mark.parametrize("llm_id", ["kimi-k2.6", "cairnly-coding"])
async def test_gateway_selected_llm_resolves_through_registry_adapter(runtime_settings, llm_id) -> None:
    catalog = _catalog(supports_multiple_system_messages=False)
    catalog["data"][0]["id"] = llm_id
    gateway = _Gateway([catalog])
    registry = _registry(runtime_settings, gateway)
    try:
        model, model_config = await registry.build_model_with_config(llm_id)
        assert isinstance(model, StreamingOpenAIChatModel)
        assert model_config.model_name == llm_id
        assert model_config.display_name == "Kimi K2.6"
        assert profile_value(model.profile, "openai_chat_supports_multiple_system_messages") is False
        assert await registry.get_input_capabilities(llm_id) == (True, False)
        assert gateway.calls == ["/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_user_provider_llm_resolves_through_user_adapter(runtime_settings, monkeypatch) -> None:
    sentinel = object()
    seen: dict[str, Any] = {}

    class _Client:
        def __init__(self, **kwargs) -> None:
            return None

        def build_model(self, provider, model, preset):
            seen["provider_id"] = provider.id
            seen["model_name"] = model.model_name
            seen["strategy"] = preset.model_discovery.strategy
            seen["supports_multiple_system_messages"] = (
                model.supports_multiple_system_messages
            )
            return sentinel

        async def discover_models(self, provider, preset, price_map):
            return []

        async def aclose(self) -> None:
            return None

    monkeypatch.setattr(llm_registry_models_module, "OpenAICompatibleLlmClient", _Client)
    registry = _registry(runtime_settings, _Gateway([_catalog()]))
    try:
        await registry.create_provider(
            LlmProviderCreateRequest(
                kind="openai",
                api_key="sk-test",
                models=[
                    LlmModelConfig(
                        llm_id="openai:gpt-test",
                        model_name="gpt-test",
                        supports_image_input=True,
                        supports_document_input=False,
                        supports_multiple_system_messages=False,
                    )
                ],
            )
        )
        model = await registry.build_model("openai:gpt-test")
        assert model is sentinel
        assert seen == {
            "provider_id": "openai",
            "model_name": "gpt-test",
            "strategy": "openai_models",
            "supports_multiple_system_messages": False,
        }
        assert await registry.get_input_capabilities("openai:gpt-test") == (True, False)
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_explicit_incognito_models_build_through_the_gateway(
    runtime_settings,
    monkeypatch,
) -> None:
    sentinel = object()
    seen: dict[str, Any] = {}

    class _Client:
        def build_model(self, provider, model, preset):
            seen["provider_id"] = provider.id
            seen["model_name"] = model.model_name
            seen["context_length"] = model.context_length
            seen["strategy"] = preset.model_discovery.strategy
            seen["supports_multiple_system_messages"] = (
                model.supports_multiple_system_messages
            )
            return sentinel

    catalog = {
        "version": 2,
        "data": [
            {
                "llm_id": "private-kimi",
                "model_name": "private-kimi",
                "display_name": "Kimi",
                "context_length": 256_000,
                "supports_image_input": True,
                "supports_document_input": False,
                "supports_multiple_system_messages": False,
            },
            {
                "llm_id": "private-glm",
                "model_name": "private-glm",
                "display_name": "GLM",
                "context_length": 256_000,
            },
            {
                "llm_id": "mimo-v2",
                "model_name": "mimo-v2-0717",
                "display_name": "MiMo V2",
                "context_length": 1_000_000,
            },
        ],
    }
    registry = _registry(runtime_settings, _Gateway([catalog]))
    monkeypatch.setattr(registry, "_client_for_provider", lambda *_: _Client())
    try:
        model = await registry.build_model("private-kimi", incognito=True)
        assert model is sentinel
        assert seen == {
            "provider_id": "cairnly_gateway",
            "model_name": "private-kimi",
            "context_length": 256_000,
            "strategy": "cairnly_gateway",
            "supports_multiple_system_messages": False,
        }
        assert await registry.get_context_window("private-kimi", incognito=True) == 256_000
        assert await registry.get_input_capabilities("private-kimi", incognito=True) == (True, False)
        assert await registry.get_context_window("private-glm", incognito=True) == 256_000
        assert await registry.build_model("mimo-v2", incognito=True) is sentinel
        assert seen["model_name"] == "mimo-v2-0717"
        assert (
            await registry.get_context_window("mimo-v2", incognito=True)
            == 1_000_000
        )
        with pytest.raises(llm_registry_module.LlmRegistryError, match="not enabled"):
            await registry.get_context_window("unknown-model", incognito=True)
        models = await registry.list_models(incognito=True)
        assert {model["llm_id"]: model["provider_id"] for model in models} == {
            "private-kimi": "cairnly_gateway",
            "private-glm": "cairnly_gateway",
            "mimo-v2": "cairnly_gateway",
        }
        assert registry._http_clients == {}
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_catalog_cache_is_shared_across_registry_paths(runtime_settings) -> None:
    gateway = _Gateway([_catalog()])
    registry = _registry(runtime_settings, gateway)
    try:
        models = await registry.list_models()
        providers = await registry.list_providers()
        discovery = await registry.discover_models("cairnly_gateway")
        context_window = await registry.get_context_window("kimi-k2.6")

        assert models[0]["context_length"] == 200_000
        assert providers[0].models[0]["context_length"] == 200_000
        assert discovery.models[0].context_length == 200_000
        assert context_window == 200_000
        assert gateway.calls == ["/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_catalog_ttl_expiry_refetches(runtime_settings) -> None:
    gateway = _Gateway([_catalog(200_000), _catalog(256_000)])
    registry = _registry(runtime_settings, gateway)
    try:
        first = await registry.list_models()
        registry._gateway_model_cache_expires_at = 0
        second = await registry.list_models()

        assert first[0]["context_length"] == 200_000
        assert second[0]["context_length"] == 256_000
        assert gateway.calls == ["/llm/v1/models", "/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_catalog_manual_refresh_refetches(runtime_settings) -> None:
    gateway = _Gateway([_catalog(200_000), _catalog(256_000)])
    registry = _registry(runtime_settings, gateway)
    try:
        first = await registry.list_models()
        await registry._gateway_model_payload(force_refresh=True)
        second = await registry.list_models()

        assert first[0]["context_length"] == 200_000
        assert second[0]["context_length"] == 256_000
        assert gateway.calls == ["/llm/v1/models", "/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_catalog_failure_does_not_extend_stale_authorization(runtime_settings) -> None:
    gateway = _Gateway([_catalog(200_000), RuntimeError("gateway unavailable")])
    registry = _registry(runtime_settings, gateway)
    try:
        first = await registry.list_models()
        registry._gateway_model_cache_expires_at = 0
        second = await registry.list_models()

        assert first[0]["context_length"] == 200_000
        assert second == []
        assert await registry.get_context_window("kimi-k2.6") == 200_000
        assert gateway.calls == ["/llm/v1/models", "/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_catalog_cold_failure_uses_empty_catalog_and_default_context(
    runtime_settings,
) -> None:
    gateway = _Gateway([RuntimeError("gateway unavailable")])
    registry = _registry(runtime_settings, gateway)
    try:
        assert await registry.list_models() == []
        assert await registry.get_context_window("kimi-k2.6") == DEFAULT_CONTEXT_WINDOW
        assert gateway.calls == ["/llm/v1/models"]
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_catalog_descriptions_and_effort_survive_runtime_projection(runtime_settings):
    metadata = {
        "description": "General purpose", "description_i18n": {"zh-CN": "中文"},
        "supports_reasoning": True, "reasoning_levels": ["low", "high"],
        "default_reasoning_effort": "high",
    }
    payload = _catalog()
    payload["data"][0].update(metadata)
    registry = _registry(runtime_settings, _Gateway([payload]))
    try:
        entries = await registry.list_models()
        entry = next(entry for entry in entries if entry["llm_id"] == "kimi-k2.6")
        for key, value in metadata.items():
            assert entry[key] == value
        _, model = await registry.build_model_with_config("kimi-k2.6")
        assert model.default_reasoning_effort == "high"
        assert model.description_i18n == {"zh-CN": "中文"}
        incognito = registry._normalize_incognito_model({
            "llm_id": "private-model", "model_name": "private-model", **metadata,
        })
        model = registry._incognito_model_config(incognito)
        for key, value in metadata.items():
            assert incognito[key] == value
            assert getattr(model, key) == value
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_incognito_catalog_outage_does_not_advertise_unverified_models(runtime_settings):
    registry = _registry(runtime_settings, _Gateway([RuntimeError("catalog unavailable")]))
    try:
        # A typed outage, not an empty or bundled list: access is unverified.
        with pytest.raises(llm_registry_module.LlmRegistryError) as error:
            await registry.list_models(incognito=True)
        assert (error.value.status_code, error.value.code) == (503, "model_access_unavailable")
    finally:
        await registry.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("incognito", [False, True])
@pytest.mark.parametrize("in_incognito_catalog", [False, True])
async def test_model_id_does_not_select_privacy_mode(
    runtime_settings, monkeypatch, incognito, in_incognito_catalog,
):
    from unittest.mock import AsyncMock

    catalog = _catalog(context_length=123_456, supports_image_input=True)
    catalog["data"][0]["id"] = "cairnly-coding"
    registry = _registry(runtime_settings, _Gateway([catalog]))
    direct = {"id": "cairnly-coding", "llm_id": "cairnly-coding", "model_name": "direct-model", "display_name": "Direct",
              "context_length": 654_321, "supports_image_input": False}
    lookup = AsyncMock(return_value=direct if in_incognito_catalog else None)
    monkeypatch.setattr(registry, "_find_incognito_model", lookup)
    seen = []

    class Client:
        def build_model(self, provider, model, preset):
            seen.append(provider.id)
            return object()

    monkeypatch.setattr(registry, "_client_for_provider", lambda *_: Client())
    try:
        if incognito and not in_incognito_catalog:
            with pytest.raises(llm_registry_module.LlmRegistryError, match="not enabled"):
                await registry.build_model("cairnly-coding", incognito=True)
            assert not await registry.is_available_fallback("cairnly-coding", incognito=True)
            assert not seen
            return
        await registry.build_model("cairnly-coding", incognito=incognito)
        assert seen == ["cairnly_gateway"]
        assert await registry.get_context_window("cairnly-coding", incognito=incognito) == (
            654_321 if incognito else 123_456
        )
        assert await registry.get_input_capabilities("cairnly-coding", incognito=incognito) == (
            (False, False) if incognito else (True, False)
        )
        assert await registry.is_available_fallback("cairnly-coding", incognito=incognito)
        if not incognito:
            lookup.assert_not_awaited()
    finally:
        await registry.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("refresh_result", ["old_server", "unavailable"])
async def test_catalog_compression_wiring_disables_on_old_or_unavailable_server(
    runtime_settings,
    monkeypatch,
    refresh_result,
):
    import gzip

    import httpx2
    import local_runtime.llm.retry_transport as transport_module

    catalog = _catalog()
    catalog["cairnly_capabilities"] = {
        "request_gzip": {
            "max_encoded_bytes": 16000000,
            "max_decoded_bytes": 64000000,
        },
        "request_delta": {"version": 1, "ttl_seconds": 600, "max_bases": 8},
    }
    next_result = _catalog() if refresh_result == "old_server" else RuntimeError("offline")
    registry = _registry(runtime_settings, _Gateway([catalog, next_result]))
    bodies = []

    def handler(request):
        bodies.append(request)
        return httpx2.Response(200, json={})

    monkeypatch.setattr(transport_module, "runtime_transport", lambda: httpx2.MockTransport(handler))
    body = b'{"messages":[{"role":"user","content":"' + b"abc " * 30000 + b'"}]}'
    try:
        # Build the client before discovery to verify later capability updates reach it.
        client = registry._gateway_client()._http_client
        endpoint = runtime_settings.api_gateway_url + "/llm/v1/chat/completions"
        await client.post(endpoint, content=body, headers={"Content-Type": "application/json"})
        await registry._gateway_model_payload(force_refresh=True)
        assert registry._gateway_request_delta.limits() == (600, 8)
        await client.post(endpoint, content=body, headers={"Content-Type": "application/json"})
        if refresh_result == "unavailable":
            # A failed refresh raises instead of serving the previous catalog.
            with pytest.raises(RuntimeError, match="offline"):
                await registry._gateway_model_payload(force_refresh=True)
        else:
            await registry._gateway_model_payload(force_refresh=True)
        assert registry._gateway_request_delta.limits() is None
        await client.post(endpoint, content=body, headers={"Content-Type": "application/json"})
        assert [r.headers.get("content-encoding") for r in bodies] == [None, "gzip", None]
        # Full bodies ask to be kept with or without known support; old servers ignore it.
        assert [r.headers.get("x-cairnly-request-delta") for r in bodies] == ["base"] * 3
        assert gzip.decompress(bodies[1].content) == bodies[0].content == bodies[2].content == body
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_gateway_settings_api_switches_compression_and_deltas_separately(runtime_settings):
    from types import SimpleNamespace

    import httpx2
    from fastapi import FastAPI
    from local_runtime.gateway.settings_router import router

    registry = _registry(runtime_settings, _Gateway([]))
    gzip_policy = registry._gateway_request_compression
    delta_policy = registry._gateway_request_delta
    gzip_policy.update({"cairnly_capabilities": {"request_gzip": {
        "max_encoded_bytes": 1024, "max_decoded_bytes": 2048,
    }}}, ttl_seconds=300)
    delta_policy.update({"cairnly_capabilities": {"request_delta": {
        "version": 1, "ttl_seconds": 300, "max_bases": 4,
    }}})
    app = FastAPI()
    app.state.manager = SimpleNamespace(llm_registry=registry)
    app.include_router(router)
    url = "/api/gateway/settings"
    try:
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as client:
            assert (await client.get(url)).json() == {"request_compression": True, "request_delta": True}
            assert gzip_policy.limits() == (1024, 2048)
            assert delta_policy.limits() == (300, 4)
            # Each switch is its own: turning gzip off leaves deltas on.
            response = await client.put(url, json={"request_compression": False})
            assert response.status_code == 200
            assert response.json() == {"request_compression": False, "request_delta": True}
            assert gzip_policy.limits() is None
            assert delta_policy.limits() == (300, 4)
            response = await client.put(url, json={"request_delta": False})
            assert response.json() == {"request_compression": False, "request_delta": False}
            assert delta_policy.limits() is None
            for payload in (
                {},
                {"request_compression": "false"},
                {"request_delta": None},
                {"request_compression": True, "unknown": 1},
            ):
                assert (await client.put(url, json=payload)).status_code == 422
            assert (await client.get(url)).json() == {"request_compression": False, "request_delta": False}
    finally:
        await registry.aclose()

    restarted = _registry(runtime_settings, _Gateway([]))
    try:
        assert restarted._gateway_request_compression.enabled is False
        assert restarted._gateway_request_delta.enabled is False
        settings = await restarted.update_gateway_settings(request_delta=True)
        assert (settings.request_compression, settings.request_delta) == (False, True)
        assert restarted._gateway_request_compression.enabled is False
        assert restarted._gateway_request_delta.enabled is True
    finally:
        await restarted.aclose()


def test_settings_saved_before_the_delta_switch_keep_deltas_on(runtime_settings):
    from local_runtime.gateway.settings import SETTINGS_FILE, GatewaySettingsStore

    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / SETTINGS_FILE).write_text('{"request_compression": false}')
    settings = GatewaySettingsStore(data_dir).load()
    assert (settings.request_compression, settings.request_delta) == (False, True)


def test_unreadable_gateway_settings_keep_compression_on(runtime_settings):
    from local_runtime.gateway.settings import SETTINGS_FILE, GatewaySettingsStore

    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / SETTINGS_FILE).write_text("{not json")
    assert GatewaySettingsStore(data_dir).load().request_compression is True


@pytest.mark.asyncio
@pytest.mark.parametrize("incognito", [False, True])
async def test_without_a_configured_gateway_only_your_own_providers_are_listed(runtime_settings, incognito) -> None:
    runtime_settings.api_gateway_url = None
    gateway = _Gateway([_catalog()])
    registry = _registry(runtime_settings, gateway)
    try:
        providers = await registry.list_providers(incognito=incognito)

        assert [p.id for p in providers if p.id == "cairnly_gateway"] == []
        assert gateway.calls == []
    finally:
        await registry.aclose()
