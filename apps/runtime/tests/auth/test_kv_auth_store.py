"""KeyValueAuthStore — auth token persistence over py-key-value-aio.

Backend-agnostic adapter tests: an in-memory backend for fast/hermetic logic
coverage, plus the real file-tree backend for durability + on-disk perms, and
the facade factory wiring.
"""

from __future__ import annotations

import os
import stat
import warnings
from pathlib import Path

import pytest
from local_runtime.auth.facade import _create_auth_store
from local_runtime.persistence.auth.kv_store import KeyValueAuthStore, build_filetree_kv


def _memory_kv():
    from key_value.aio.stores.memory import MemoryStore

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)  # "unstable store" notice
        return MemoryStore()


@pytest.mark.asyncio
async def test_save_load_clear_roundtrip() -> None:
    store = KeyValueAuthStore(_memory_kv())
    await store.save({"session_token": "tok", "user": {"id": "u1"}})

    loaded = await store.load()
    assert loaded is not None
    assert loaded["session_token"] == "tok"
    assert loaded["user"]["id"] == "u1"
    assert loaded["provider"] == "supabase"  # stamped on save

    await store.clear()
    assert await store.load() is None


@pytest.mark.asyncio
async def test_provider_isolation() -> None:
    store = KeyValueAuthStore(_memory_kv())
    await store.save({"session_token": "first_tok"}, provider="supabase")
    await store.save({"session_token": "other_tok"}, provider="other")

    assert (await store.load(provider="supabase"))["session_token"] == "first_tok"
    assert (await store.load(provider="other"))["session_token"] == "other_tok"
    await store.clear(provider="supabase")
    assert await store.load(provider="supabase") is None
    assert (await store.load(provider="other"))["session_token"] == "other_tok"


@pytest.mark.asyncio
async def test_filetree_backend_persists_and_is_owner_only(tmp_path: Path) -> None:
    directory = tmp_path / "auth-store"

    store = KeyValueAuthStore(build_filetree_kv(directory))
    await store.save({"session_token": "tok", "user": {"id": "u1"}})

    # A fresh adapter over the same directory reads the persisted value.
    reopened = KeyValueAuthStore(build_filetree_kv(directory))
    loaded = await reopened.load()
    assert loaded is not None and loaded["session_token"] == "tok"

    # The backend writes owner-only files (no token hand-rolling on our side).
    token_files = [p for p in directory.rglob("*") if p.is_file()]
    assert token_files, "expected the file-tree backend to write at least one file"
    for p in token_files:
        if os.name != "nt":  # Windows uses ACLs, not POSIX mode bits.
            assert stat.S_IMODE(p.stat().st_mode) == 0o600


@pytest.mark.asyncio
async def test_legacy_auth_json_is_ignored_after_upgrade(tmp_path: Path) -> None:
    # Rollout scenario: an existing user upgrades with a pre-existing auth.json.
    # The new store reads auth-store/, so the legacy file is ignored and the
    # user is treated as logged out (one-time re-login) — no crash, no error.
    (tmp_path / "auth.json").write_text(
        '{"session_token": "old-token", "user": {"id": "u1"}, "provider": "legacy"}',
        encoding="utf-8",
    )
    store = _create_auth_store(auth_path=tmp_path / "auth.json")
    assert await store.load() is None


@pytest.mark.asyncio
async def test_factory_uses_kv_store_for_file_path(tmp_path: Path) -> None:
    store = _create_auth_store(auth_path=tmp_path / "auth.json")
    assert isinstance(store, KeyValueAuthStore)

    await store.save({"session_token": "tok"})
    assert (await store.load())["session_token"] == "tok"
    # Rooted next to the legacy auth.json location, not at auth.json itself.
    assert (tmp_path / "auth-store").is_dir()
    assert not (tmp_path / "auth.json").exists()


@pytest.mark.asyncio
async def test_a_moved_store_still_opens_and_keeps_its_tokens(tmp_path: Path) -> None:
    # The data folder moves as a whole (renamed ~/.zod-dev to ~/.cairnly-dev, or a
    # new CAIRNLY_HOME); the store records its folder's absolute path and must
    # follow it rather than refuse to open.
    before = tmp_path / "old-home" / "auth-store"
    await KeyValueAuthStore(build_filetree_kv(before)).save({"session_token": "tok"})

    after = tmp_path / "new-home" / "auth-store"
    after.parent.mkdir()
    before.rename(after)

    store = KeyValueAuthStore(build_filetree_kv(after))
    loaded = await store.load()
    assert loaded is not None
    assert loaded["session_token"] == "tok"
    await store.save({"session_token": "next"})
    assert (await store.load())["session_token"] == "next"
    assert not before.exists()
