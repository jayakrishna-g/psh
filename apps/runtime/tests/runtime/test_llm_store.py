from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.llm.store import LlmProviderStore, build_llm_provider_store


def test_build_llm_provider_store_uses_registry_sqlite_path(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)

    assert store._db_path == tmp_path / "llm-registry.sqlite3"


@pytest.mark.asyncio
async def test_llm_provider_store_serializes_concurrent_provider_updates(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "llm-registry.sqlite3"
    stores = [LlmProviderStore(db_path), LlmProviderStore(db_path), LlmProviderStore(db_path)]
    await stores[0].save(
        LlmProviderConfig(
            id="openai",
            kind="openai",
            display_name="OpenAI",
            base_url="https://api.openai.com/v1",
        )
    )

    async def add_model(store: LlmProviderStore, model_name: str) -> None:
        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            model = LlmModelConfig(
                llm_id=f"openai:{model_name}",
                model_name=model_name,
            )
            return provider.model_copy(
                update={"models": [*provider.models, model]},
            )

        await store.update("openai", mutate)

    await asyncio.gather(
        add_model(stores[0], "model-a"),
        add_model(stores[1], "model-b"),
        add_model(stores[2], "model-c"),
    )

    provider = await stores[0].get("openai")

    assert provider is not None
    assert sorted(model.model_name for model in provider.models) == [
        "model-a",
        "model-b",
        "model-c",
    ]
