from __future__ import annotations

import asyncio
import json
import sqlite3
import stat
from pathlib import Path

import pytest
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.llm.store import (
    LlmProviderStore,
    LlmProviderStoreConflictError,
    LlmProviderStoreCorruptError,
    LlmProviderStoreNotFoundError,
    build_llm_provider_store,
)


def _provider(provider_id: str = "openai", **overrides) -> LlmProviderConfig:
    return LlmProviderConfig(
        id=provider_id,
        kind=overrides.pop("kind", "openai"),
        display_name=overrides.pop("display_name", "OpenAI"),
        base_url="https://api.openai.com/v1",
        **overrides,
    )


async def test_providers_are_saved_as_a_readable_owner_only_json_file(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)

    await store.save(_provider(api_key="sk-test", models=[LlmModelConfig(llm_id="openai:gpt", model_name="gpt")]))

    path = tmp_path / "llm-providers.json"
    payload = json.loads(path.read_text())
    assert payload["version"] == 1
    [entry] = payload["providers"]
    assert entry["id"] == "openai"
    assert entry["api_key"] == "sk-test"
    assert entry["models"][0]["model_name"] == "gpt"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert await build_llm_provider_store(tmp_path).get("openai") == await store.get("openai")


async def test_an_empty_data_dir_has_no_providers_and_writes_nothing(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)

    assert await store.list() == []
    assert not (tmp_path / "llm-providers.json").exists()


async def test_create_update_and_delete(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)
    await store.create(lambda existing: _provider())

    with pytest.raises(LlmProviderStoreConflictError):
        await store.create(lambda existing: _provider())
    updated = await store.update("openai", lambda p: p.model_copy(update={"enabled": False}))
    with pytest.raises(LlmProviderStoreNotFoundError):
        await store.update("missing", lambda p: p)
    with pytest.raises(ValueError, match="cannot change provider id"):
        await store.update("openai", lambda p: p.model_copy(update={"id": "other"}))

    assert updated.enabled is False
    assert (await store.get("openai")).enabled is False
    assert await store.delete("openai") is True
    assert await store.delete("openai") is False
    assert await store.list() == []


async def test_providers_list_in_kind_then_name_order(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)
    await store.save(_provider("b", kind="openai", display_name="beta"))
    await store.save(_provider("a", kind="anthropic", display_name="Zed"))
    await store.save(_provider("c", kind="openai", display_name="Alpha"))

    assert [p.id for p in await store.list()] == ["a", "c", "b"]


async def test_concurrent_updates_from_separate_stores_are_all_kept(tmp_path: Path) -> None:
    path = tmp_path / "llm-providers.json"
    stores = [LlmProviderStore(path), LlmProviderStore(path), LlmProviderStore(path)]
    await stores[0].save(_provider())

    async def add_model(store: LlmProviderStore, model_name: str) -> None:
        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            model = LlmModelConfig(llm_id=f"openai:{model_name}", model_name=model_name)
            return provider.model_copy(update={"models": [*provider.models, model]})

        await store.update("openai", mutate)

    await asyncio.gather(*(add_model(store, name) for store, name in zip(stores, ["a", "b", "c"], strict=True)))

    provider = await stores[0].get("openai")
    assert sorted(model.model_name for model in provider.models) == ["a", "b", "c"]


async def test_a_corrupt_file_is_reported_not_silently_replaced(tmp_path: Path) -> None:
    path = tmp_path / "llm-providers.json"
    path.write_text("{not json")
    store = build_llm_provider_store(tmp_path)

    with pytest.raises(LlmProviderStoreCorruptError):
        await store.list()
    with pytest.raises(LlmProviderStoreCorruptError):
        await store.save(_provider())
    assert path.read_text() == "{not json"


def _legacy_registry(path: Path, rows: list[tuple]) -> None:
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE llm_provider (id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, "
        "base_url TEXT, api_key TEXT, enabled INTEGER NOT NULL DEFAULT 1, models TEXT NOT NULL DEFAULT '[]', "
        "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.executemany("INSERT INTO llm_provider VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
    conn.commit()
    conn.close()


async def test_providers_from_the_old_sqlite_registry_are_imported_once(tmp_path: Path) -> None:
    models = json.dumps([{"llm_id": "local:llama", "model_name": "llama"}])
    _legacy_registry(tmp_path / "llm-registry.sqlite3", [
        ("local", "openai", "Local", "http://127.0.0.1:11434/v1", "key-1", 0, models, "2026-01-01T00:00:00Z",
         "2026-01-02T00:00:00Z"),
        ("broken", "", "", None, None, 1, "not json", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
    ])

    [provider] = await build_llm_provider_store(tmp_path).list()

    assert provider.id == "local"
    assert provider.api_key == "key-1"
    assert provider.enabled is False
    assert provider.models[0].model_name == "llama"
    assert provider.created_at == "2026-01-01T00:00:00Z"
    assert (tmp_path / "llm-providers.json").exists()
    assert not (tmp_path / "llm-registry.sqlite3").exists()
    assert (tmp_path / "llm-registry.sqlite3.migrated").exists()

    await build_llm_provider_store(tmp_path).delete("local")
    assert await build_llm_provider_store(tmp_path).list() == []


async def test_an_unreadable_old_registry_is_kept_and_imported_once_it_is_readable(tmp_path: Path) -> None:
    legacy = tmp_path / "llm-registry.sqlite3"
    legacy.write_bytes(b"this is not a database" * 100)
    store = build_llm_provider_store(tmp_path)

    with pytest.raises(LlmProviderStoreCorruptError):
        await store.list()
    with pytest.raises(LlmProviderStoreCorruptError):
        await store.save(_provider())
    assert legacy.exists()
    assert not (tmp_path / "llm-providers.json").exists()

    legacy.unlink()
    _legacy_registry(legacy, [
        ("local", "openai", "Local", None, "key-1", 1, "[]", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
    ])
    assert [p.id for p in await store.list()] == ["local"]


async def test_an_old_registry_without_a_provider_table_counts_as_empty(tmp_path: Path) -> None:
    (tmp_path / "llm-registry.sqlite3").touch()

    assert await build_llm_provider_store(tmp_path).list() == []


async def test_entries_this_version_cannot_read_survive_a_change(tmp_path: Path) -> None:
    store = build_llm_provider_store(tmp_path)
    await store.save(_provider())
    path = tmp_path / "llm-providers.json"
    payload = json.loads(path.read_text())
    unreadable = {"id": "future", "kind": ["unexpected"], "api_key": "sk-keep"}
    payload["providers"].append(unreadable)
    path.write_text(json.dumps(payload))

    assert [p.id for p in await store.list()] == ["openai"]
    await store.save(_provider("second", display_name="Second"))
    await store.delete("openai")

    assert unreadable in json.loads(path.read_text())["providers"]
    assert [p.id for p in await store.list()] == ["second"]
