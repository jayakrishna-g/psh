"""``LlmRegistry.build_fingerprint``: what an agent's model was built from.

A built agent holds a model bound to the provider's credentials, base URL and
shared HTTP client as they were at build time. Editing a provider in settings
changes the key or URL and *closes that client*; the agent keeps the closed
client and the old key. The fingerprint is what lets the agent notice at the
start of its next turn, so these pin exactly which registry changes move it —
and which must not (an unrelated provider, an outage).
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.llm.registry import LlmRegistry
from local_runtime.llm.schemas import (
    LlmModelConfig,
    LlmModelUpdateRequest,
    LlmProviderConfig,
    LlmProviderUpdateRequest,
)
from local_runtime.llm.store import LlmProviderStore

LLM_ID = "local:coder"


class _Registry(LlmRegistry):
    """Offline: no marketplace presets, no pricing map, a catalog tests control."""

    gateway_catalog: list[dict[str, Any]]

    async def _provider_preset(self, kind):
        return self._cached_provider_preset(kind)

    async def _pricing_map(self, *, force_refresh: bool = False):
        return None

    async def _gateway_models(self):
        return self.gateway_catalog

    async def _gateway_model_payload(self, *, force_refresh: bool = False):
        return {"object": "list", "data": self.gateway_catalog}


def _provider(provider_id: str = "local", *, api_key: str = "key-1", **model: Any) -> LlmProviderConfig:
    return LlmProviderConfig(
        id=provider_id,
        kind="openai",
        display_name=provider_id,
        base_url="http://localhost:8000/v1",
        api_key=api_key,
        models=[
            LlmModelConfig(
                llm_id=f"{provider_id}:coder", model_name="coder", context_length=32_000, **model
            )
        ],
    )


@pytest.fixture
async def registry(runtime_settings, tmp_path: Path):
    registry = _Registry(
        settings=runtime_settings,
        gateway=SimpleNamespace(),
        auth=SimpleNamespace(),
        store=LlmProviderStore(tmp_path / "llm-providers.json"),
    )
    registry.gateway_catalog = []
    await registry._store.save(_provider())
    try:
        yield registry
    finally:
        await registry.aclose()


async def _fingerprint(registry: LlmRegistry, llm_id: str = LLM_ID) -> str | None:
    return await registry.build_fingerprint(llm_id)


async def test_the_fingerprint_is_stable_when_nothing_changed(registry) -> None:
    first = await _fingerprint(registry)

    assert first is not None
    assert await _fingerprint(registry) == first


async def test_the_fingerprint_does_not_contain_the_key(registry) -> None:
    assert "key-1" not in (await _fingerprint(registry) or "")


@pytest.mark.parametrize(
    "update",
    [
        LlmProviderUpdateRequest(api_key="key-2"),
        LlmProviderUpdateRequest(base_url="http://localhost:9000/v1"),
        LlmProviderUpdateRequest(enabled=False),
    ],
    ids=["api-key", "base-url", "disabled"],
)
async def test_editing_the_provider_changes_it(registry, update) -> None:
    before = await _fingerprint(registry)

    await registry.update_provider("local", update)

    assert await _fingerprint(registry) != before


async def test_saving_the_same_key_again_changes_it_once_a_client_exists(registry) -> None:
    # An update closes the provider's shared client even when nothing it was
    # built with changed; a model built before that holds the closed client.
    registry._http_client("local")  # what a build does
    before = await _fingerprint(registry)

    await registry.update_provider("local", LlmProviderUpdateRequest(api_key="key-1"))

    assert await _fingerprint(registry) != before


async def test_saving_a_provider_nobody_built_on_changes_nothing(registry) -> None:
    before = await _fingerprint(registry)

    await registry.update_provider("local", LlmProviderUpdateRequest(api_key="key-1"))

    assert await _fingerprint(registry) == before


async def test_deleting_the_provider_changes_it(registry) -> None:
    registry._http_client("local")
    before = await _fingerprint(registry)

    await registry.delete_provider("local")

    assert await _fingerprint(registry) != before


async def test_editing_the_model_changes_it(registry) -> None:
    before = await _fingerprint(registry)

    await registry.update_model("local", LLM_ID, LlmModelUpdateRequest(context_length=64_000))

    assert await _fingerprint(registry) != before


async def test_deleting_the_model_changes_it(registry) -> None:
    before = await _fingerprint(registry)

    await registry.delete_model("local", LLM_ID)

    assert await _fingerprint(registry) != before


async def test_another_providers_edit_does_not_change_it(registry) -> None:
    await registry._store.save(_provider("other"))
    registry._http_client("other")
    before = await _fingerprint(registry)

    await registry.update_provider("other", LlmProviderUpdateRequest(api_key="rotated"))
    await registry.delete_provider("other")

    assert await _fingerprint(registry) == before


async def test_a_gateway_model_follows_its_catalog_entry(registry) -> None:
    entry = {"llm_id": "gw-model", "id": "gw-model", "model_name": "gw-model", "context_length": 128_000}
    registry.gateway_catalog = [entry]
    before = await _fingerprint(registry, "gw-model")

    registry.gateway_catalog = [{**entry, "context_length": 256_000}]

    assert await _fingerprint(registry, "gw-model") != before


async def test_an_outage_is_unknown_not_a_change(registry) -> None:
    async def broken(*args, **kwargs):
        raise RuntimeError("catalog outage")

    registry._find_gateway_model = broken

    assert await registry.build_fingerprint("not-a-user-model") is None


async def test_catalog_metadata_the_build_never_reads_does_not_move_a_gateway_fingerprint(
    registry,
) -> None:
    # Pricing, labels, read-only flags and descriptions refresh with the catalog;
    # none of them is read by a built agent, so they must not rebuild warm ones.
    entry = {"llm_id": "gw-model", "id": "gw-model", "model_name": "gw-model", "context_length": 128_000}
    registry.gateway_catalog = [entry]
    before = await _fingerprint(registry, "gw-model")

    registry.gateway_catalog = [
        {
            **entry,
            "pricing": {"input": 1.2, "output": 4.8},
            "readonly": True,
            "provider_label": "Gateway",
            "upstream_provider_id": "p-42",
            "description": "Now with a new blurb",
            "description_i18n": {"zh": "新的说明"},
        }
    ]

    assert await _fingerprint(registry, "gw-model") == before


@pytest.mark.parametrize(
    "change",
    [
        {"context_length": 256_000},
        {"supports_image_input": True},
        {"supports_reasoning": True, "reasoning_levels": ["low", "high"]},
        {"image_assistance_model_id": "vision-model"},
        {"display_name": "Renamed"},
    ],
    ids=["context", "image-input", "reasoning", "image-assistance", "display-name"],
)
async def test_catalog_fields_the_build_does_read_move_a_gateway_fingerprint(registry, change) -> None:
    entry = {"llm_id": "gw-model", "id": "gw-model", "model_name": "gw-model", "context_length": 128_000}
    registry.gateway_catalog = [entry]
    before = await _fingerprint(registry, "gw-model")

    registry.gateway_catalog = [{**entry, **change}]

    assert await _fingerprint(registry, "gw-model") != before


async def test_a_user_models_display_name_is_part_of_the_fingerprint(registry) -> None:
    before = await _fingerprint(registry)

    await registry.update_model("local", LLM_ID, LlmModelUpdateRequest(display_name="Coder (renamed)"))
    renamed = await _fingerprint(registry)

    assert renamed != before  # the display name is baked into the built agent
