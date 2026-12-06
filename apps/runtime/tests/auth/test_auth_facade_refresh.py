"""AuthFacade session validation and access-token refresh against Supabase.

- ``refresh_authenticated_user`` signs out (``session_expired``) only when
  Supabase refuses the access token; on an outage it serves the cached identity
  so the runtime stays usable offline.
- An access token within the refresh leeway of its expiry is refreshed once,
  however many callers ask for it at the same time. Supabase refusing the
  refresh token signs out; an outage keeps the session.
- A payload staged without a refresh token is never refreshed here.
- ``force_refresh_access_token`` always emits a terminal refresh signal.
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import httpx2
import pytest
from local_runtime.auth.facade import ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS, AuthFacade
from local_runtime.settings import RuntimeSettings

from tests.supabase_fake import SUPABASE_ANON_KEY, SUPABASE_URL, FakeSupabase


def _facade(tmp_path: Path) -> AuthFacade:
    settings = RuntimeSettings(
        default_cwd=tmp_path,
        db_path=tmp_path / "t.db",
        auth_path=tmp_path / "auth.json",
        supabase_url=SUPABASE_URL,
        supabase_anon_key=SUPABASE_ANON_KEY,
    )
    return AuthFacade(settings, db=None, session_factory=None)


def _payload(
    *,
    access_token: str = "access-0",
    refresh_token: str | None = "refresh-0",
    expires_in: float = 3600,
    user_id: str = "u1",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "session_token": access_token,
        "access_token": access_token,
        "expires_at": int(time.time() + expires_in),
        "user": {"id": user_id},
        "provider": "supabase",
    }
    if refresh_token is not None:
        payload["refresh_token"] = refresh_token
    return payload


def _offline(_request: httpx2.Request) -> httpx2.Response:
    raise httpx2.ConnectError("offline")


# -- Validation ----------------------------------------------------------------


async def test_validation_outage_serves_cached_identity(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    fake_supabase.route("GET", "/auth/v1/user", _offline)

    user = await facade.refresh_authenticated_user(force=True)

    assert user == {"id": "u1"}
    assert await facade.load_access_token() == "access-0"


async def test_validation_server_error_serves_cached_identity(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    fake_supabase.route("GET", "/auth/v1/user", lambda _r: httpx2.Response(503))

    assert await facade.refresh_authenticated_user(force=True) == {"id": "u1"}
    assert await facade.load_access_token() == "access-0"


async def test_refused_access_token_expires_the_session(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)
    # access-0 is unknown to the fake, so Supabase answers 401.

    user = await facade.refresh_authenticated_user(force=True)

    assert user is None
    assert await facade.load_access_token() is None
    assert signals == ["session_expired"]


async def test_validation_stores_the_supabase_user_in_the_cairnly_shape(
    tmp_path: Path, fake_supabase: FakeSupabase
) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    fake_supabase.sign_in("u1", access_token="access-0")
    fake_supabase.users["access-0"]["user_metadata"] = {"full_name": "Ada"}

    user = await facade.refresh_authenticated_user(force=True)

    assert user is not None
    assert user["id"] == "u1" and user["name"] == "Ada" and user["email"] == "u1@example.com"
    request = fake_supabase.calls("GET", "/auth/v1/user")[0]
    assert request.headers["authorization"] == "Bearer access-0"
    assert request.headers["apikey"] == SUPABASE_ANON_KEY


async def test_validation_is_cached_for_its_ttl(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    fake_supabase.sign_in("u1", access_token="access-0")
    await facade.refresh_authenticated_user(force=True)

    await facade.refresh_authenticated_user()
    await facade.refresh_authenticated_user()

    assert len(fake_supabase.calls("GET", "/auth/v1/user")) == 1


# -- Refresh -------------------------------------------------------------------


async def test_token_near_expiry_is_refreshed(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS - 10))
    fake_supabase.refresh_tokens["refresh-0"] = "u1"
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    token = await facade.load_access_token()

    assert token is not None and token != "access-0"
    stored = await facade.store.load()
    assert stored is not None
    assert stored["session_token"] == stored["access_token"] == token
    assert stored["refresh_token"] not in {None, "refresh-0"}
    assert stored["expires_at"] > time.time() + ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS
    assert stored["user"]["id"] == "u1"
    # A rotated token for the same account is not a new sign-in.
    assert signals == []


async def test_token_far_from_expiry_is_not_refreshed(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=3600))

    assert await facade.load_access_token() == "access-0"
    assert fake_supabase.refreshes() == []


async def test_access_token_for_returns_the_refreshed_token(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=5))
    fake_supabase.refresh_tokens["refresh-0"] = "u1"

    token = await facade.access_token_for("u1")

    assert token is not None and token != "access-0"
    assert await facade.access_token_for("someone-else") is None


async def test_concurrent_callers_share_one_refresh(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=5))
    fake_supabase.refresh_tokens["refresh-0"] = "u1"
    entered, release = asyncio.Event(), asyncio.Event()
    serve_token = fake_supabase._token

    async def slow_token(request: httpx2.Request) -> httpx2.Response:
        entered.set()
        await release.wait()
        return serve_token(request)

    fake_supabase.route("POST", "/auth/v1/token", slow_token)

    first = asyncio.create_task(facade.load_access_token())
    await asyncio.wait_for(entered.wait(), 5)
    second = asyncio.create_task(facade.access_token_for("u1"))
    await asyncio.sleep(0.05)  # the second caller is now waiting on the refresh
    release.set()
    tokens = await asyncio.gather(first, second)

    assert len(fake_supabase.refreshes()) == 1
    assert tokens[0] == tokens[1] != "access-0"


async def test_refused_refresh_signs_out_with_session_expired(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=5))
    # refresh-0 is unknown to the fake: Supabase answers 400 refresh_token_not_found.
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    assert await facade.load_access_token() is None
    assert await facade.store.load() is None
    assert await facade.get_authenticated_user() is None
    assert signals == ["session_expired"]


@pytest.mark.parametrize("outage", ["offline", "server_error"])
async def test_refresh_outage_keeps_the_session(tmp_path: Path, fake_supabase: FakeSupabase, outage: str) -> None:
    facade = _facade(tmp_path)
    payload = _payload(expires_in=5)
    await facade.save_auth_payload(payload)
    fake_supabase.route(
        "POST",
        "/auth/v1/token",
        _offline if outage == "offline" else (lambda _r: httpx2.Response(503)),
    )
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    assert await facade.load_access_token() == "access-0"
    stored = await facade.store.load()
    assert stored is not None
    assert {key: stored[key] for key in ("access_token", "refresh_token", "expires_at")} == {
        key: payload[key] for key in ("access_token", "refresh_token", "expires_at")
    }
    assert signals == []


async def test_staged_access_token_only_payload_is_never_refreshed(
    tmp_path: Path, fake_supabase: FakeSupabase
) -> None:
    facade = _facade(tmp_path)
    # SSH-remote runtimes are staged with an access token and no refresh token;
    # only the desktop runtime may spend the refresh token.
    await facade.save_auth_payload(_payload(refresh_token=None, expires_in=-60))

    assert await facade.load_access_token() == "access-0"
    assert await facade.access_token_for("u1") == "access-0"
    assert fake_supabase.refreshes() == []


async def test_whoami_check_refreshes_before_validating(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload(expires_in=5))
    fake_supabase.refresh_tokens["refresh-0"] = "u1"

    user = await facade.refresh_authenticated_user(force=True)

    assert user is not None and user["id"] == "u1"
    validated = fake_supabase.calls("GET", "/auth/v1/user")
    assert [r.headers["authorization"] for r in validated] == [f"Bearer {await facade.load_access_token()}"]


# -- Logout and signals --------------------------------------------------------


async def test_logout_signs_out_of_supabase(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())

    await facade.logout()

    (request,) = fake_supabase.calls("POST", "/auth/v1/logout")
    assert request.headers["authorization"] == "Bearer access-0"
    assert await facade.store.load() is None


async def test_logout_while_offline_still_clears_the_session(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload(_payload())
    fake_supabase.route("POST", "/auth/v1/logout", _offline)

    await facade.logout()

    assert await facade.store.load() is None


def test_payload_from_session_has_the_stored_shape() -> None:
    session = FakeSupabase().session_for("u1")

    payload = AuthFacade.payload_from_session(session)

    assert payload == {
        "session_token": session["access_token"],
        "access_token": session["access_token"],
        "refresh_token": session["refresh_token"],
        "expires_at": session["expires_at"],
        "provider": "supabase",
        "user": payload["user"],
    }
    assert payload["user"]["id"] == "u1" and payload["user"]["email"] == "u1@example.com"


async def test_force_refresh_emits_failed_when_store_raises(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    signals: list[str] = []
    facade.set_auth_event_callback(signals.append)

    async def _boom(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("store down")

    facade.store.load = _boom

    with pytest.raises(RuntimeError):
        await facade.force_refresh_access_token()

    # Terminal signal emitted despite the failure: machine leaves REFRESHING.
    assert signals == ["refresh_started", "refresh_failed"]
