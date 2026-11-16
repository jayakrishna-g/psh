"""Browser OAuth must work with the transport auth used by CLI ensure."""

from __future__ import annotations

from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from fastapi.testclient import TestClient
from local_runtime.auth import http_router as auth_routes
from local_runtime.main import create_runtime_app

from tests.supabase_fake import SUPABASE_URL


@pytest.fixture
def browser_login(runtime_settings, fake_supabase):
    runtime_settings.api_gateway_url = "http://127.0.0.1:1"
    runtime_settings.registry_url = "http://127.0.0.1:1"
    auth_routes._pending_logins.clear()
    auth_routes._clear_last_callback_error()
    fake_supabase.issue_code("browser-code", "browser-user")
    try:
        # Use the production composition root and lifespan: mounting the auth
        # router alone misses dependencies installed by create_runtime_app.
        with TestClient(create_runtime_app(runtime_settings, auth_token="runtime-token")) as client:
            assert client.get("/ready").status_code == 200
            yield client, fake_supabase
    finally:
        auth_routes._pending_logins.clear()
        auth_routes._clear_last_callback_error()


def test_browser_login_on_transport_authenticated_runtime(browser_login):
    browser, supabase = browser_login
    client_headers = {"Authorization": "Bearer runtime-token"}
    response = browser.get("/api/auth/login-url", headers=client_headers)
    assert response.status_code == 200
    login_url = response.json()["auth_url"]
    assert login_url == "http://testserver/api/auth/login"

    # shell.openExternal opens an ordinary browser with no transport header.
    response = browser.get(login_url)
    assert response.status_code == 200, response.text
    response = browser.get("/api/auth/login/start?provider=github", follow_redirects=False)
    assert response.status_code == 302, response.text
    location = response.headers["location"]
    assert location.startswith(f"{SUPABASE_URL}/auth/v1/authorize?")
    assert "runtime-token" not in location
    redirect_to = urlsplit(parse_qs(urlsplit(location).query)["redirect_to"][0])
    assert f"{redirect_to.scheme}://{redirect_to.netloc}{redirect_to.path}" == "http://testserver/api/auth/callback"
    # The verifier lives in the runtime, so the return trip needs no cookie
    # (Safari may drop it, and a magic link may open in another browser).
    browser.cookies.clear()
    response = browser.get(f"/api/auth/callback?{redirect_to.query}&code=browser-code")
    assert response.status_code == 200, response.text
    assert "Signed in" in response.text
    assert len(supabase.calls("POST", "/auth/v1/token", grant_type="pkce")) == 1

    response = browser.get("/api/auth/whoami", headers=client_headers)
    assert response.status_code == 200, response.text
    assert response.json()["id"] == "browser-user"
    # The session is committed through the real AuthFacade and auth store.
    response = browser.get("/api/auth/session-token", headers=client_headers)
    assert response.json()["session_token"] in supabase.users


def _post_form(browser, fields: dict[str, str]):
    return browser.post(
        "/api/auth/login/start",
        content=urlencode(fields),
        headers={"content-type": "application/x-www-form-urlencoded"},
    )


def test_password_sign_in_signs_the_runtime_in(browser_login):
    browser, supabase = browser_login
    supabase.add_password_user("ada@example.com", "correct horse", "password-user")

    response = _post_form(browser, {"email": "ada@example.com", "password": "correct horse", "intent": "password"})

    assert response.status_code == 200, response.text
    assert "Signed in" in response.text
    whoami = browser.get("/api/auth/whoami", headers={"Authorization": "Bearer runtime-token"})
    assert whoami.json()["id"] == "password-user"


def test_a_wrong_password_shows_the_form_again_with_the_reason(browser_login):
    browser, supabase = browser_login
    supabase.add_password_user("ada@example.com", "correct horse", "password-user")

    response = _post_form(browser, {"email": "ada@example.com", "password": "wrong", "intent": "password"})

    assert response.status_code == 400
    assert "Invalid login credentials" in response.text and 'name="password"' in response.text
    assert browser.get("/api/auth/whoami", headers={"Authorization": "Bearer runtime-token"}).status_code == 401


def test_password_intent_needs_a_password(browser_login):
    browser, supabase = browser_login

    response = _post_form(browser, {"email": "ada@example.com", "password": "", "intent": "password"})

    assert response.status_code == 400 and "Enter your password." in response.text
    assert supabase.calls("POST", "/auth/v1/token") == []


def test_creating_an_account_signs_in_straight_away(browser_login):
    browser, supabase = browser_login

    response = _post_form(browser, {"email": "new@example.com", "password": "s3cret-pass", "intent": "signup"})

    assert response.status_code == 200, response.text
    assert "Signed in" in response.text
    assert auth_routes._pending_logins == {}
    # The new account can sign in again with the same password.
    login = _post_form(browser, {"email": "new@example.com", "password": "s3cret-pass", "intent": "password"})
    assert "Signed in" in login.text


def test_creating_an_account_that_needs_confirmation_asks_to_check_email(browser_login):
    browser, supabase = browser_login
    supabase.confirm_signups = True

    response = _post_form(browser, {"email": "new@example.com", "password": "s3cret-pass", "intent": "signup"})

    assert response.status_code == 200
    assert "Confirm your email" in response.text
    redirect_to = urlsplit(supabase.calls("POST", "/auth/v1/signup")[0].url.params["redirect_to"])
    assert redirect_to.path == "/api/auth/callback"
    assert parse_qs(redirect_to.query)["state"][0] in auth_routes._pending_logins


def test_creating_an_account_for_a_taken_email_explains_why(browser_login):
    browser, supabase = browser_login
    supabase.add_password_user("ada@example.com", "correct horse", "password-user")

    response = _post_form(browser, {"email": "ada@example.com", "password": "other-pass", "intent": "signup"})

    assert response.status_code == 400 and "User already registered" in response.text
    assert auth_routes._pending_logins == {}


def test_browser_callback_rejects_unknown_state_without_exchanging(browser_login):
    browser, supabase = browser_login
    response = browser.get("/api/auth/callback?code=browser-code&state=unknown-state")
    assert response.status_code == 400, response.text
    assert auth_routes.MISSING_LOGIN_STATE_MESSAGE in response.text
    assert supabase.calls("POST", "/auth/v1/token") == []


def test_browser_routes_do_not_expose_client_auth_apis(browser_login):
    browser, supabase = browser_login
    for headers in ({}, {"Authorization": "Bearer wrong-token"}):
        for method, path in (
            ("GET", "/api/auth/whoami"),
            ("GET", "/api/auth/login-url"),
            ("GET", "/api/auth/session-token"),
            ("POST", "/api/auth/logout"),
            ("POST", "/api/auth/reload-session"),
            ("POST", "/api/auth/stage-session"),
            ("POST", "/api/auth/finalize-scope"),
            ("GET", "/api/workspaces"),
        ):
            response = browser.request(method, path, headers=headers)
            assert response.status_code == 401, (method, path, response.text)
            assert response.json()["message"] == "Missing or invalid bearer token"
    assert supabase.requests == []
