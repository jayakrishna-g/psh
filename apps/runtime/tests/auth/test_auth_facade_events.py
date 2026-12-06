"""1B.3 — AuthFacade emits decoupled auth signal names at mutation points."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from local_runtime.auth.facade import AuthFacade
from local_runtime.settings import RuntimeSettings

from tests.supabase_fake import SUPABASE_ANON_KEY, SUPABASE_URL


def _facade(tmp_path: Path) -> AuthFacade:
    settings = RuntimeSettings(
        supabase_url=SUPABASE_URL,
        supabase_anon_key=SUPABASE_ANON_KEY,
        cairnly_mesh_secret="test-mesh-secret",
        default_cwd=tmp_path,
        db_path=tmp_path / "t.db",
        auth_path=tmp_path / "auth.json",  # keep the KV store under tmp, not ~/.cairnly-runtime
    )
    # File-backed auth store: no DB/session_factory needed.
    return AuthFacade(settings, db=None, session_factory=None)


@pytest.mark.asyncio
async def test_save_payload_with_token_emits_authenticated(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    await facade.save_auth_payload({"session_token": "t", "user": {"id": "u1"}})
    assert "authenticated" in signals


@pytest.mark.asyncio
async def test_save_payload_without_token_does_not_authenticate(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    await facade.save_auth_payload({"user": {"id": "u1"}})  # no token
    assert "authenticated" not in signals


@pytest.mark.asyncio
async def test_legacy_reload_racing_login_preserves_authentication_signal(tmp_path: Path) -> None:
    from local_runtime.auth.http_router import reload_session

    facade = _facade(tmp_path)
    signals = []
    facade.set_auth_event_callback(signals.append)
    persisted = asyncio.Event()
    proceed = asyncio.Event()
    original = facade.store.save

    async def save(payload):
        await original(payload)
        persisted.set()
        await proceed.wait()

    facade.store.save = save
    login = asyncio.create_task(facade.save_auth_payload({"session_token": "new", "user": {"id": "u1"}}))
    await asyncio.wait_for(persisted.wait(), timeout=2)
    # Hold the login's write until the reload is queued behind it, so the
    # reload publishes the new credential before the login's notification.
    reload = asyncio.create_task(reload_session(facade))
    await asyncio.sleep(0.05)
    proceed.set()
    await asyncio.gather(login, reload)
    assert signals == ["authenticated"]
    assert await facade.load_access_token() == "new"


@pytest.mark.asyncio
async def test_clear_payload_emits_logged_out(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    await facade.clear_auth_payload()
    assert signals == ["logged_out"]


@pytest.mark.asyncio
async def test_failed_authoritative_validation_emits_session_expired(tmp_path: Path, fake_supabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload({"session_token": "expired", "user": {"id": "u1"}})
    # Supabase does not know the token "expired": GET /auth/v1/user answers 401.
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    assert await facade.refresh_authenticated_user(force=True) is None

    assert signals == ["session_expired"]
    assert await facade.load_access_token() is None


@pytest.mark.asyncio
async def test_force_refresh_success_emits_refresh_succeeded(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload({"session_token": "t", "user": {"id": "u1"}})

    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    token = await facade.force_refresh_access_token()

    assert token == "t"
    assert signals == ["refresh_started", "refresh_succeeded"]


@pytest.mark.asyncio
async def test_callback_exception_does_not_break_auth(tmp_path: Path) -> None:
    facade = _facade(tmp_path)

    def boom(_signal: str) -> None:
        raise RuntimeError("listener boom")

    facade.set_auth_event_callback(boom)
    # Must not raise despite the failing listener.
    await facade.clear_auth_payload()
