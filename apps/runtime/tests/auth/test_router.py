"""Auth routes: Supabase PKCE sign-in (OAuth and magic link), callback, whoami.

The routes run against the real ``AuthFacade`` and auth store; only Supabase
is faked (tests/supabase_fake.py).
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from local_runtime.auth import http_router as auth_routes
from local_runtime.auth.facade import AuthFacade
from local_runtime.deps import get_auth_facade
from local_runtime.settings import RuntimeSettings

from tests.supabase_fake import SUPABASE_ANON_KEY, SUPABASE_URL, FakeSupabase

RUNTIME = "http://runtime.local"


@pytest.fixture(autouse=True)
def _clear_pending_logins() -> Iterator[None]:
    auth_routes._pending_logins.clear()
    auth_routes._clear_last_callback_error()
    yield
    auth_routes._pending_logins.clear()
    auth_routes._clear_last_callback_error()


def _facade(tmp_path: Path, *, configured: bool = True, scope_user_id: str | None = None) -> AuthFacade:
    settings = RuntimeSettings(
        _env_file=None,
        scope_user_id=scope_user_id,
        default_cwd=tmp_path,
        db_path=tmp_path / "cairnly.db",
        auth_path=tmp_path / "auth.json",
        supabase_url=SUPABASE_URL if configured else None,
        supabase_anon_key=SUPABASE_ANON_KEY if configured else None,
    )
    return AuthFacade(settings, db=None, session_factory=None)


def _client(auth: AuthFacade) -> TestClient:
    app = FastAPI()
    app.dependency_overrides[get_auth_facade] = lambda: auth
    app.include_router(auth_routes.router)
    app.include_router(auth_routes.browser_router)
    return TestClient(app, base_url=RUNTIME)


@pytest.fixture
def auth(tmp_path: Path, fake_supabase: FakeSupabase) -> AuthFacade:
    return _facade(tmp_path)


@pytest.fixture
def client(auth: AuthFacade) -> TestClient:
    return _client(auth)


def _s256(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


def _start_oauth(client: TestClient, provider: str = "github") -> tuple[str, dict[str, list[str]]]:
    """Start an OAuth sign-in; return its ``state`` and the authorize query."""
    response = client.get("/api/auth/login/start", params={"provider": provider}, follow_redirects=False)
    assert response.status_code == 302, response.text
    location = urlsplit(response.headers["location"])
    query = parse_qs(location.query)
    redirect_to = urlsplit(query["redirect_to"][0])
    (state,) = parse_qs(redirect_to.query)["state"]
    return state, query


# -- Sign-in start -------------------------------------------------------------


def test_login_url_points_the_browser_at_the_sign_in_page(client: TestClient) -> None:
    response = client.get("/api/auth/login-url")

    assert response.status_code == 200
    assert response.json() == {"auth_url": f"{RUNTIME}/api/auth/login"}


def test_sign_in_page_offers_both_providers_and_email(client: TestClient) -> None:
    response = client.get("/api/auth/login")

    assert response.status_code == 200
    assert f"{RUNTIME}/api/auth/login/start?provider=github" in response.text
    assert f"{RUNTIME}/api/auth/login/start?provider=google" in response.text
    assert 'name="email"' in response.text


@pytest.mark.parametrize("provider", ["github", "google"])
def test_oauth_start_redirects_to_supabase_with_a_pkce_challenge(client: TestClient, provider: str) -> None:
    response = client.get("/api/auth/login/start", params={"provider": provider}, follow_redirects=False)

    assert response.status_code == 302
    location = urlsplit(response.headers["location"])
    query = parse_qs(location.query)
    (state,) = auth_routes._pending_logins
    assert f"{location.scheme}://{location.netloc}{location.path}" == f"{SUPABASE_URL}/auth/v1/authorize"
    assert query["provider"] == [provider]
    assert query["code_challenge_method"] == ["s256"]
    assert query["redirect_to"] == [f"{RUNTIME}/api/auth/callback?state={state}"]
    verifier, _ = auth_routes._pending_logins[state]
    assert query["code_challenge"] == [_s256(verifier)]


def test_oauth_start_refuses_an_unknown_provider(client: TestClient) -> None:
    response = client.get("/api/auth/login/start", params={"provider": "not-a-provider"}, follow_redirects=False)

    assert response.status_code == 400
    assert auth_routes._pending_logins == {}


def test_magic_link_start_emails_a_pkce_link(client: TestClient, fake_supabase: FakeSupabase) -> None:
    response = client.post("/api/auth/login/start", data={"email": " ada@example.com "})

    assert response.status_code == 200
    assert "Check your email" in response.text
    assert "ada@example.com" in response.text
    (request,) = fake_supabase.calls("POST", "/auth/v1/otp")
    body = json.loads(request.content)
    assert body["email"] == "ada@example.com"
    assert body["code_challenge_method"] == "s256"
    (state,) = auth_routes._pending_logins
    assert request.url.params["redirect_to"] == f"{RUNTIME}/api/auth/callback?state={state}"
    assert body["code_challenge"] == _s256(auth_routes._pending_logins[state][0])


def test_magic_link_start_requires_an_email(client: TestClient, fake_supabase: FakeSupabase) -> None:
    response = client.post("/api/auth/login/start", data={"email": "  "})

    assert response.status_code == 400
    assert "Enter a valid email address." in response.text
    assert fake_supabase.calls("POST", "/auth/v1/otp") == []


def test_gated_email_shows_the_waitlist_message(client: TestClient, fake_supabase: FakeSupabase) -> None:
    fake_supabase.route(
        "POST",
        "/auth/v1/otp",
        lambda _r: httpx2.Response(
            403, json={"msg": "Cairnly is invite-only for now. You're on the waitlist."}
        ),
    )

    response = client.post("/api/auth/login/start", data={"email": "new@example.com"})

    assert response.status_code == 400
    assert "invite-only for now" in response.text and "waitlist" in response.text
    # The page lets the user try again, and the abandoned flow is forgotten.
    assert 'name="email"' in response.text
    assert auth_routes._pending_logins == {}


def test_magic_link_outage_is_not_shown_as_a_rejection(client: TestClient, fake_supabase: FakeSupabase) -> None:
    fake_supabase.route("POST", "/auth/v1/otp", lambda _r: httpx2.Response(500, json={"msg": "db down"}))

    response = client.post("/api/auth/login/start", data={"email": "ada@example.com"})

    assert response.status_code == 502
    assert auth_routes.TOKEN_EXCHANGE_FAILED_MESSAGE in response.text
    assert "db down" not in response.text
    assert auth_routes._pending_logins == {}


def test_magic_link_network_failure_says_so(client: TestClient, fake_supabase: FakeSupabase) -> None:
    def offline(_request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("[Errno 61] Connection refused")

    fake_supabase.route("POST", "/auth/v1/otp", offline)

    response = client.post("/api/auth/login/start", data={"email": "ada@example.com"})

    assert response.status_code == 503
    assert "network connection" in response.text
    assert auth_routes._pending_logins == {}


def test_pending_logins_expire_and_stay_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth_routes.time, "time", lambda: 1000.0)
    auth_routes._pending_logins["expired"] = ("old", 999.0)

    states = [auth_routes._new_pending_login()[0] for _ in range(auth_routes.MAX_PENDING_LOGINS + 1)]

    assert "expired" not in auth_routes._pending_logins
    assert len(auth_routes._pending_logins) <= auth_routes.MAX_PENDING_LOGINS
    assert auth_routes._pop_pending_login(states[-1]) is not None
    assert auth_routes._pop_pending_login(states[0]) is None  # evicted as the oldest


# -- Callback ------------------------------------------------------------------


def test_callback_exchanges_the_code_with_the_kept_verifier(
    client: TestClient, auth: AuthFacade, fake_supabase: FakeSupabase
) -> None:
    state, query = _start_oauth(client)
    fake_supabase.issue_code("code-1", "user-1")

    response = client.get("/api/auth/callback", params={"state": state, "code": "code-1"})

    assert response.status_code == 200, response.text
    assert "Signed in" in response.text
    (exchange,) = fake_supabase.calls("POST", "/auth/v1/token", grant_type="pkce")
    body = json.loads(exchange.content)
    assert body["auth_code"] == "code-1"
    assert _s256(body["code_verifier"]) == query["code_challenge"][0]
    assert state not in auth_routes._pending_logins

    whoami = client.get("/api/auth/whoami")
    assert whoami.status_code == 200, whoami.text
    assert whoami.json()["id"] == "user-1"
    assert isinstance(whoami.json()["session_expires_at"], int)
    token = client.get("/api/auth/session-token").json()["session_token"]
    assert token in fake_supabase.users


def test_callback_after_a_magic_link_signs_in(client: TestClient, fake_supabase: FakeSupabase) -> None:
    client.post("/api/auth/login/start", data={"email": "ada@example.com"})
    (state,) = auth_routes._pending_logins
    fake_supabase.issue_code("code-2", "ada")

    response = client.get("/api/auth/callback", params={"state": state, "code": "code-2"})

    assert response.status_code == 200, response.text
    assert client.get("/api/auth/whoami").json()["id"] == "ada"


def test_callback_with_an_unknown_state_does_not_exchange(client: TestClient, fake_supabase: FakeSupabase) -> None:
    fake_supabase.issue_code("code-1", "user-1")

    response = client.get("/api/auth/callback", params={"state": "unknown", "code": "code-1"})

    assert response.status_code == 400
    assert auth_routes.MISSING_LOGIN_STATE_MESSAGE in response.text
    assert fake_supabase.calls("POST", "/auth/v1/token") == []
    assert client.get("/api/auth/whoami").json()["detail"]["kind"] == "token_exchange_failed"


def test_callback_with_an_expired_state_does_not_exchange(
    client: TestClient, fake_supabase: FakeSupabase, monkeypatch: pytest.MonkeyPatch
) -> None:
    state, _ = _start_oauth(client)
    fake_supabase.issue_code("code-1", "user-1")
    later = auth_routes.time.time() + auth_routes.PENDING_LOGIN_MAX_AGE_SECONDS + 1
    monkeypatch.setattr(auth_routes.time, "time", lambda: later)

    response = client.get("/api/auth/callback", params={"state": state, "code": "code-1"})

    assert response.status_code == 400
    assert auth_routes.MISSING_LOGIN_STATE_MESSAGE in response.text
    assert fake_supabase.calls("POST", "/auth/v1/token") == []


@pytest.mark.parametrize("params", [{"code": "code-1"}, {"error": "access_denied"}, {}])
def test_callback_consumes_the_state_on_every_outcome(client: TestClient, params: dict[str, str]) -> None:
    state, _ = _start_oauth(client)

    client.get("/api/auth/callback", params={"state": state, **params})

    assert state not in auth_routes._pending_logins


def test_callback_reports_a_provider_error(client: TestClient, fake_supabase: FakeSupabase) -> None:
    state, _ = _start_oauth(client)

    response = client.get(
        "/api/auth/callback",
        params={"state": state, "error": "access_denied", "error_description": "The user denied access"},
    )
    whoami = client.get("/api/auth/whoami")

    assert response.status_code == 400
    assert "The user denied access" in response.text
    assert fake_supabase.calls("POST", "/auth/v1/token") == []
    assert whoami.status_code == 401
    assert whoami.json()["detail"]["kind"] == "auth_service_error"
    assert whoami.json()["detail"]["message"] == "The user denied access"


def test_callback_without_a_code_fails(client: TestClient) -> None:
    state, _ = _start_oauth(client)

    response = client.get("/api/auth/callback", params={"state": state})

    assert response.status_code == 400
    assert "Missing authorization code." in response.text


def test_callback_rejected_exchange_is_not_labelled_a_network_failure(
    client: TestClient, fake_supabase: FakeSupabase
) -> None:
    state, _ = _start_oauth(client)
    # code-1 was never issued: Supabase answers 400 flow_state_not_found.

    callback = client.get("/api/auth/callback", params={"state": state, "code": "code-1"})
    whoami = client.get("/api/auth/whoami")

    assert callback.status_code == 400
    assert auth_routes.TOKEN_EXCHANGE_FAILED_MESSAGE in callback.text
    assert "network connection" not in callback.text
    assert "flow state" not in callback.text
    assert whoami.status_code == 401
    assert whoami.json()["detail"]["kind"] == "token_exchange_failed"
    assert "reason" not in whoami.json()["detail"]


def test_callback_classifies_an_exchange_transport_failure(client: TestClient, fake_supabase: FakeSupabase) -> None:
    state, _ = _start_oauth(client)

    def blocked(_request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("[WinError 10013] socket access forbidden")

    fake_supabase.route("POST", "/auth/v1/token", blocked)

    response = client.get("/api/auth/callback", params={"state": state, "code": "code-1"})
    whoami = client.get("/api/auth/whoami")

    assert response.status_code == 400
    assert "sign-in service" in response.text and "network connection" in response.text
    assert "WinError" not in response.text
    assert whoami.status_code == 401
    assert whoami.json()["detail"] == {
        "code": "callback_failed",
        "kind": "token_exchange_failed",
        "message": auth_routes.TOKEN_EXCHANGE_NETWORK_MESSAGE,
        "reason": "socket_forbidden",
        "at": auth_routes._last_callback_error["at"],
    }


def test_successful_callback_clears_an_earlier_failure(client: TestClient, fake_supabase: FakeSupabase) -> None:
    client.get("/api/auth/callback", params={"state": "unknown", "code": "x"})
    state, _ = _start_oauth(client)
    fake_supabase.issue_code("code-1", "user-1")

    client.get("/api/auth/callback", params={"state": state, "code": "code-1"})

    assert auth_routes._last_callback_error is None


# -- whoami and session routes ---------------------------------------------------


def test_whoami_is_503_when_supabase_is_not_configured(tmp_path: Path, fake_supabase: FakeSupabase) -> None:
    client = _client(_facade(tmp_path, configured=False))

    whoami = client.get("/api/auth/whoami")

    assert whoami.status_code == 503
    assert "SUPABASE_URL" in whoami.json()["detail"]
    assert client.get("/api/auth/login").status_code == 503
    start = client.get("/api/auth/login/start", params={"provider": "github"}, follow_redirects=False)
    assert start.status_code == 503
    assert client.post("/api/auth/login/start", data={"email": "a@b.c"}).status_code == 503
    assert fake_supabase.requests == []


def test_whoami_is_401_when_signed_out(client: TestClient, fake_supabase: FakeSupabase) -> None:
    response = client.get("/api/auth/whoami")

    assert response.status_code == 401
    assert response.json()["detail"] == "Not authenticated"
    assert fake_supabase.requests == []


async def test_whoami_force_revalidates_with_supabase(
    client: TestClient, auth: AuthFacade, fake_supabase: FakeSupabase
) -> None:
    session = fake_supabase.session_for("user-1")
    await auth.save_auth_payload(auth.payload_from_session(session))

    assert client.get("/api/auth/whoami").status_code == 200
    assert fake_supabase.calls("GET", "/auth/v1/user") == []  # freshly saved: within the TTL
    response = client.get("/api/auth/whoami", params={"force": "true"})

    assert response.status_code == 200
    assert response.json()["session_expires_at"] == session["expires_at"]
    assert len(fake_supabase.calls("GET", "/auth/v1/user")) == 1


async def test_reload_session_publishes_externally_staged_credentials(
    client: TestClient, auth: AuthFacade, fake_supabase: FakeSupabase
) -> None:
    assert client.get("/api/auth/whoami").status_code == 401
    fake_supabase.sign_in("user-1", access_token="staged")
    await auth.store.save({"session_token": "staged", "access_token": "staged", "provider": "supabase"})

    response = client.post("/api/auth/reload-session")

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    whoami = client.get("/api/auth/whoami")
    assert whoami.status_code == 200, whoami.text
    assert whoami.json()["id"] == "user-1"


async def test_logout_signs_out_of_supabase(client: TestClient, auth: AuthFacade, fake_supabase: FakeSupabase) -> None:
    await auth.save_auth_payload(auth.payload_from_session(fake_supabase.session_for("user-1")))

    assert client.post("/api/auth/logout").json() == {"ok": True}

    assert len(fake_supabase.calls("POST", "/auth/v1/logout")) == 1
    assert client.get("/api/auth/whoami").status_code == 401


@pytest.mark.parametrize("embedded", ["other-user", "", 42])
async def test_stage_session_refuses_embedded_user_from_another_scope(tmp_path: Path, embedded: object) -> None:
    auth = _facade(tmp_path, scope_user_id="user-1")
    client = _client(auth)

    response = client.post("/api/auth/stage-session", json={
        "user_id": "user-1", "payload": {"session_token": "secret", "user": {"id": embedded}},
    })

    assert response.status_code == 409
    assert await auth.store.load() is None
