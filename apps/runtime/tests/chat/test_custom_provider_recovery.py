"""Custom recovery follows the resolved adapter and configuration, not names."""
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.llm.registry import LlmRegistry
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.llm.store import LlmProviderStore
from local_runtime.settings import RuntimeSettings


@pytest.mark.asyncio
async def test_custom_recovery_fingerprint_tracks_credentials_endpoint_and_model(tmp_path):
    store = LlmProviderStore(tmp_path / "llm-providers.json")
    registry = LlmRegistry(settings=RuntimeSettings(default_cwd=tmp_path),
                           gateway=MagicMock(), auth=MagicMock(), store=store)
    provider = LlmProviderConfig(id="custom", kind="openai", display_name="Custom",
        base_url="https://custom.invalid/v1", api_key="synthetic-secret",
        models=[LlmModelConfig(llm_id="custom:model", model_name="model")])
    # Use the bundled preset without network/catalog discovery.
    from local_runtime.llm.presets import provider_preset_catalog_json
    from local_runtime.llm.schemas import ProviderPreset
    presets = provider_preset_catalog_json()
    preset = next(p for p in presets["providers"] if p["kind"] == "openai")
    registry._provider_preset = AsyncMock(return_value=ProviderPreset.model_validate(preset))
    await store.save(provider)
    original = await registry.custom_recovery_fingerprint("custom:model")
    assert isinstance(original, str) and len(original) == 64
    assert "synthetic-secret" not in original
    for changes in ({"api_key": "rotated-secret"}, {"base_url": "https://other.invalid/v1"},
                    {"models": [LlmModelConfig(llm_id="custom:model", model_name="other")]},
                    {"enabled": False}):
        await store.save(provider.model_copy(update=changes))
        assert await registry.custom_recovery_fingerprint("custom:model") != original
    await store.save(provider)
    assert await registry.custom_recovery_fingerprint("custom:model") == original
    assert await registry.custom_recovery_fingerprint("missing") is None
    for strategy in ("anthropic_models", "gemini_models"):
        p = next(p for p in presets["providers"] if p["model_discovery"]["strategy"] == strategy)
        registry._provider_preset = AsyncMock(return_value=ProviderPreset.model_validate(p))
        assert await registry.custom_recovery_fingerprint("custom:model") is None


@pytest.mark.asyncio
async def test_fallback_eligibility_preserves_gateway_and_privacy_boundaries(runtime_settings):
    registry = LlmRegistry(settings=runtime_settings,
                           gateway=MagicMock(), auth=MagicMock())
    def gateway_model(model, *, allow_stale):
        # Automatic fallback must require a fresh model authorization result.
        assert allow_stale is False
        return {} if model in {'gateway', 'custom'} else None

    registry._find_incognito_model = AsyncMock(side_effect=lambda model: {} if model == 'private-work' else None)
    registry._find_gateway_model = AsyncMock(side_effect=gateway_model)
    registry._find_user_model = AsyncMock(side_effect=lambda model: ('provider', 'model') if model == 'custom' else None)
    try:
        assert not await registry.is_available_fallback('private-work')
        assert await registry.is_available_fallback('gateway')
        assert not await registry.is_available_fallback('custom')
        assert not await registry.is_available_fallback('missing')
        assert not await registry.is_available_fallback('gateway', incognito=True)
        assert await registry.is_available_fallback('private-work', incognito=True)
    finally:
        await registry.aclose()
