from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import httpx2
import pytest
from local_runtime.auth.facade import AuthFacade

from tests.supabase_fake import supabase_user


def session(name):
    return {"session_token": f"session-{name}", "user": {"id": name}}


async def test_captured_bot_account_retires_after_logout_or_same_account_relogin(
    runtime_settings, tmp_db, fake_supabase,
):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("alice"))
    fake_supabase.sign_in("alice", access_token="session-alice")
    captured = await auth.capture_authenticated_account(expected_user_id="alice")
    assert captured is not None
    assert captured.user_id == "alice"
    assert await auth.authenticated_account_is_current(captured)
    assert await auth.capture_authenticated_account(expected_user_id="bob") is None
    await auth.clear_auth_payload()
    assert not await auth.authenticated_account_is_current(captured)
    await auth.save_auth_payload(session("alice"))
    assert not await auth.authenticated_account_is_current(captured)
    replacement = await auth.capture_authenticated_account(expected_user_id="alice")
    assert replacement is not None and replacement != captured
    assert await auth.authenticated_account_is_current(replacement)


@pytest.mark.parametrize("outcome", ["valid", "expired", "malformed", "offline"])
@pytest.mark.parametrize("newer", ["login", "logout"])
async def test_stale_validation_cannot_replace_newer_auth(
    runtime_settings, tmp_db, fake_supabase, outcome, newer,
):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("old"))
    entered, release = asyncio.Event(), asyncio.Event()
    signals = []
    auth.set_auth_event_callback(signals.append)

    async def get_user(request):
        assert request.headers["authorization"] == "Bearer session-old"
        entered.set()
        await release.wait()
        if outcome == "offline":
            raise httpx2.ConnectError("offline")
        if outcome == "valid":
            return httpx2.Response(200, json=supabase_user("old"))
        return httpx2.Response(401) if outcome == "expired" else httpx2.Response(200, json={})

    fake_supabase.route("GET", "/auth/v1/user", get_user)
    checking = asyncio.create_task(auth.refresh_authenticated_user(force=True))
    await asyncio.wait_for(entered.wait(), 5)
    if newer == "login":
        await auth.save_auth_payload(session("new"))
    else:
        await auth.clear_auth_payload()
    expected_stored = await auth.store.load()
    signals_before = list(signals)
    release.set()
    assert await checking == ({"id": "new"} if newer == "login" else None)
    assert await auth.store.load() == expected_stored
    assert signals == signals_before


async def test_delayed_logout_sign_out_does_not_clear_a_new_login(runtime_settings, tmp_db, fake_supabase):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("old"))
    entered, release = asyncio.Event(), asyncio.Event()

    async def sign_out(request):
        assert request.headers["authorization"] == "Bearer session-old"
        entered.set()
        await release.wait()
        return httpx2.Response(204)

    fake_supabase.route("POST", "/auth/v1/logout", sign_out)
    logging_out = asyncio.create_task(auth.logout())
    await asyncio.wait_for(entered.wait(), 5)
    await auth.save_auth_payload(session("new"))
    expected_stored = await auth.store.load()
    release.set()
    await logging_out
    assert await auth.get_authenticated_user() == {"id": "new"}
    assert await auth.store.load() == expected_stored


@pytest.mark.parametrize("sign_out_fails", [False, True])
@pytest.mark.parametrize("refresh", ["invalidate", "validate"])
async def test_logout_clears_the_same_credential_after_cache_refresh(
    runtime_settings, tmp_db, fake_supabase, sign_out_fails, refresh,
):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("old"))
    entered, release = asyncio.Event(), asyncio.Event()

    async def sign_out(request):
        assert request.headers["authorization"] == "Bearer session-old"
        entered.set()
        await release.wait()
        if sign_out_fails:
            raise httpx2.ConnectError("offline during sign-out")
        return httpx2.Response(204)

    fake_supabase.route("POST", "/auth/v1/logout", sign_out)
    logging_out = asyncio.create_task(auth.logout())
    await asyncio.wait_for(entered.wait(), 5)
    if refresh == "invalidate":
        await auth.invalidate_auth_cache()
    else:
        fake_supabase.sign_in("old", access_token="session-old")
        await auth.refresh_authenticated_user(force=True)
    release.set()
    await logging_out
    assert await auth.get_authenticated_user() is None
    assert await auth.store.load() is None


async def test_failed_credential_clear_keeps_cache_consistent_with_disk(runtime_settings, tmp_db):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("old"))
    expected_stored = await auth.store.load()
    auth.store.clear = AsyncMock(side_effect=OSError("disk unavailable"))
    with pytest.raises(OSError, match="disk unavailable"):
        await auth.clear_auth_payload()
    assert await auth.get_authenticated_user() == {"id": "old"}
    assert await auth.store.load() == expected_stored


async def test_delayed_mutation_signal_cannot_overwrite_newer_logout(runtime_settings, tmp_db):
    auth = AuthFacade(runtime_settings, tmp_db)
    await auth.save_auth_payload(session("old"))
    signals = []
    auth.set_auth_event_callback(signals.append)
    # Hold the login's store write until a logout is queued behind it, so the
    # logout commits before the login's delayed 'authenticated' notification.
    saved, proceed = asyncio.Event(), asyncio.Event()
    original = auth.store.save

    async def save(payload):
        await original(payload)
        saved.set()
        await proceed.wait()

    auth.store.save = save
    login = asyncio.create_task(auth.save_auth_payload(session("new")))
    await asyncio.wait_for(saved.wait(), 5)
    logout = asyncio.create_task(auth.clear_auth_payload())
    await asyncio.sleep(0.05)
    proceed.set()
    await asyncio.gather(login, logout)
    assert signals == ["logged_out"]
    assert await auth.get_authenticated_user() is None
