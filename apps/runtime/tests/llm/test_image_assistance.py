import pytest
from local_runtime.llm.registry import LlmRegistry, LlmRegistryError
from local_runtime.llm.schemas import LlmModelConfig
from pydantic_ai.models.test import TestModel


@pytest.mark.parametrize("incognito", [False, True])
@pytest.mark.asyncio
async def test_assistance_only_builds_configured_available_image_model(incognito):
    class Registry(LlmRegistry):
        async def list_models(self, *, incognito=False):
            assert incognito is expected_mode
            return [
                {"id": "vision", "supports_image_input": True},
                {"id": "text", "supports_image_input": False},
            ]

        async def build_model(self, llm_id, *, incognito=False):
            assert llm_id == "vision"
            assert incognito is expected_mode
            return vision

    expected_mode = incognito
    vision = TestModel()
    registry = object.__new__(Registry)
    assert await registry.build_image_assistance_model("vision", incognito=incognito) is vision
    for invalid in ("text", "missing"):
        with pytest.raises(LlmRegistryError):
            await registry.build_image_assistance_model(invalid, incognito=incognito)


def test_catalog_image_assistance_survives_runtime_metadata_conversion():
    registry = object.__new__(LlmRegistry)
    raw = {
        "llm_id": "text",
        "model_name": "text",
        "display_name": "Text",
        "image_assistance_model_id": "vision",
    }
    for convert in (registry._gateway_model_config, registry._incognito_model_config):
        assert convert(raw).image_assistance_model_id == "vision"
    assert LlmModelConfig(llm_id="text", model_name="text").image_assistance_model_id is None


@pytest.mark.asyncio
async def test_local_model_assistance_persists_and_patch_can_clear(runtime_settings, tmp_path):
    from local_runtime.llm.schemas import (
        LlmModelCreateRequest,
        LlmModelUpdateRequest,
        LlmProviderConfig,
    )
    from local_runtime.llm.store import LlmProviderStore

    class Registry(LlmRegistry):
        async def _pricing_map(self):
            return {}

        async def list_models(self, *, incognito=False):
            return [
                self._model_entry(p, m, price_map={})
                for p in await self._store.list()
                if p.enabled
                for m in p.models
                if m.enabled
            ]

    store = LlmProviderStore(tmp_path / "llm-providers.json")
    await store.save(
        LlmProviderConfig(
            id="local",
            kind="openai",
            display_name="Local",
            base_url="http://localhost:8000/v1",
            models=[
                LlmModelConfig(
                    llm_id="local:vision", model_name="vision", supports_image_input=True
                )
            ],
        )
    )
    registry = Registry(settings=runtime_settings, gateway=None, auth=None, store=store)
    response = await registry.add_model(
        "local", LlmModelCreateRequest(model_name="text", image_assistance_model_id="local:vision")
    )
    assert response.models[-1]["image_assistance_model_id"] == "local:vision"
    await registry.update_model(
        "local", "local:text", LlmModelUpdateRequest(display_name="Renamed")
    )
    reloaded = await LlmProviderStore(tmp_path / "llm-providers.json").get("local")
    assert reloaded.models[-1].image_assistance_model_id == "local:vision"
    await registry.update_model(
        "local", "local:text", LlmModelUpdateRequest(image_assistance_model_id=None)
    )
    assert (await store.get("local")).models[-1].image_assistance_model_id is None
    response = await registry.update_model(
        "local", "local:text", LlmModelUpdateRequest(image_assistance_model_id="local:vision")
    )
    assert response.models[-1]["image_assistance_model_id"] == "local:vision"
    for invalid in ("local:text", "missing"):
        with pytest.raises(LlmRegistryError):
            await registry.update_model(
                "local", "local:text", LlmModelUpdateRequest(image_assistance_model_id=invalid)
            )
