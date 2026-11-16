"""Tests for the auth token store."""

from __future__ import annotations

import pytest
from local_runtime.persistence.sql.auth_token_store import AuthTokenStore


class TestAuthTokenStore:
    @pytest.mark.asyncio
    async def test_save_and_load(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        payload = {"access_token": "tok_123", "user": {"id": "u1", "name": "Test"}}
        await store.save(payload)
        loaded = await store.load()
        assert loaded is not None
        assert loaded["access_token"] == "tok_123"
        assert loaded["user"]["name"] == "Test"

    @pytest.mark.asyncio
    async def test_load_empty_returns_none(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        assert await store.load() is None

    @pytest.mark.asyncio
    async def test_load_user(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        await store.save({"access_token": "tok", "user": {"id": "u1", "email": "t@t.com"}})
        user = await store.load_user()
        assert user is not None
        assert user["email"] == "t@t.com"

    @pytest.mark.asyncio
    async def test_load_access_token(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        await store.save({"access_token": "tok_abc", "user": {"id": "u1"}})
        assert await store.load_access_token() == "tok_abc"

    @pytest.mark.asyncio
    async def test_clear(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        await store.save({"access_token": "tok", "user": {"id": "u1"}})
        await store.clear()
        assert await store.load() is None

    @pytest.mark.asyncio
    async def test_save_overwrites_existing(self, tmp_session_factory) -> None:
        store = AuthTokenStore(tmp_session_factory)
        await store.save({"access_token": "old", "user": {"id": "u1"}})
        await store.save({"access_token": "new", "user": {"id": "u1"}})
        assert await store.load_access_token() == "new"
