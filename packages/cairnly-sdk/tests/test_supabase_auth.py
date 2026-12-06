from __future__ import annotations

import base64
import hashlib
import json
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest

from cairnly_sdk.auth import (
    SupabaseAuthClient,
    SupabaseAuthError,
    jwt_claims,
    new_pkce_pair,
    render_sign_in_page,
    session_expires_at,
    to_cairnly_user,
)


def _jwt(claims: dict) -> str:
    def part(value: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")

    return f"{part({'alg': 'HS256'})}.{part(claims)}.sig"


class _Supabase:
    """Answers Supabase requests from a route table and records them."""

    def __init__(self, routes: dict[tuple[str, str], httpx2.Response]) -> None:
        self.routes = routes
        self.requests: list[httpx2.Request] = []

    def client(self, **kwargs) -> SupabaseAuthClient:
        def handler(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(request)
            response = self.routes.get((request.method, request.url.path))
            if response is None:
                raise AssertionError(f"unexpected request {request.method} {request.url}")
            return response

        return SupabaseAuthClient(
            url="http://supabase.test/",
            anon_key="anon",
            http_client_factory=lambda **kw: httpx2.AsyncClient(transport=httpx2.MockTransport(handler), **kw),
            **kwargs,
        )


def test_pkce_challenge_is_the_s256_of_the_verifier() -> None:
    verifier, challenge = new_pkce_pair()

    expected = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    assert challenge == expected
    assert 43 <= len(verifier) <= 128


def test_authorize_url_starts_a_pkce_oauth_sign_in() -> None:
    client = SupabaseAuthClient(url="http://supabase.test/", anon_key="anon")

    url = urlsplit(client.authorize_url(provider="github", redirect_to="http://127.0.0.1:9/cb", code_challenge="c"))

    assert url.path == "/auth/v1/authorize"
    assert parse_qs(url.query) == {
        "provider": ["github"],
        "redirect_to": ["http://127.0.0.1:9/cb"],
        "code_challenge": ["c"],
        "code_challenge_method": ["s256"],
    }
    with pytest.raises(ValueError):
        client.authorize_url(provider="not-a-provider", redirect_to="x", code_challenge="c")


@pytest.mark.asyncio
async def test_code_exchange_and_refresh_return_sessions() -> None:
    session = {"access_token": "at", "refresh_token": "rt", "expires_at": 1_900_000_000, "user": {"id": "u1"}}
    supabase = _Supabase({("POST", "/auth/v1/token"): httpx2.Response(200, json=session)})
    client = supabase.client()

    assert await client.exchange_code(auth_code="code", code_verifier="ver") == session
    assert await client.refresh("rt0") == session

    exchange, refresh = supabase.requests
    assert exchange.url.params["grant_type"] == "pkce"
    assert json.loads(exchange.content) == {"auth_code": "code", "code_verifier": "ver"}
    assert refresh.url.params["grant_type"] == "refresh_token"
    assert json.loads(refresh.content) == {"refresh_token": "rt0"}
    assert exchange.headers["apikey"] == "anon"


@pytest.mark.asyncio
async def test_a_spent_refresh_token_is_a_rejection_but_an_outage_is_not() -> None:
    rejected = _Supabase({
        ("POST", "/auth/v1/token"): httpx2.Response(400, json={"error_code": "refresh_token_not_found", "msg": "gone"}),
    })
    with pytest.raises(SupabaseAuthError) as spent:
        await rejected.client().refresh("rt")
    assert spent.value.rejected and spent.value.code == "refresh_token_not_found"

    down = _Supabase({("POST", "/auth/v1/token"): httpx2.Response(503)})
    with pytest.raises(SupabaseAuthError) as outage:
        await down.client().refresh("rt")
    assert not outage.value.rejected


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 403, 404])
async def test_get_user_returns_none_when_supabase_refuses_the_token(status: int) -> None:
    supabase = _Supabase({("GET", "/auth/v1/user"): httpx2.Response(status, json={"msg": "no"})})

    assert await supabase.client().get_user("at") is None
    assert supabase.requests[0].headers["authorization"] == "Bearer at"


@pytest.mark.asyncio
async def test_get_user_raises_on_an_outage() -> None:
    supabase = _Supabase({("GET", "/auth/v1/user"): httpx2.Response(500)})

    with pytest.raises(SupabaseAuthError):
        await supabase.client().get_user("at")


@pytest.mark.asyncio
async def test_magic_link_carries_the_pkce_challenge_and_return_url() -> None:
    supabase = _Supabase({("POST", "/auth/v1/otp"): httpx2.Response(200, json={})})

    await supabase.client().send_magic_link(email="a@b.c", redirect_to="http://127.0.0.1:9/cb", code_challenge="c")

    request = supabase.requests[0]
    assert request.url.params["redirect_to"] == "http://127.0.0.1:9/cb"
    assert json.loads(request.content) == {
        "email": "a@b.c",
        "create_user": True,
        "code_challenge": "c",
        "code_challenge_method": "s256",
    }


@pytest.mark.asyncio
async def test_password_sign_in_returns_the_session_and_wrong_credentials_are_rejected() -> None:
    session = {"access_token": "at", "refresh_token": "rt"}
    supabase = _Supabase({("POST", "/auth/v1/token"): httpx2.Response(200, json=session)})

    assert await supabase.client().sign_in_with_password(email="a@b.c", password="pw") == session
    request = supabase.requests[0]
    assert request.url.params["grant_type"] == "password"
    assert json.loads(request.content) == {"email": "a@b.c", "password": "pw"}

    refused = _Supabase(
        {
            ("POST", "/auth/v1/token"): httpx2.Response(
                400, json={"error_code": "invalid_credentials", "msg": "Invalid login credentials"}
            ),
        }
    )
    with pytest.raises(SupabaseAuthError) as wrong:
        await refused.client().sign_in_with_password(email="a@b.c", password="nope")
    assert wrong.value.rejected and wrong.value.message == "Invalid login credentials"


@pytest.mark.asyncio
async def test_password_sign_up_returns_a_session_or_none_when_confirmation_is_needed() -> None:
    session = {"access_token": "at", "refresh_token": "rt", "user": {"id": "u1"}}
    immediate = _Supabase({("POST", "/auth/v1/signup"): httpx2.Response(200, json=session)})

    assert (
        await immediate.client().sign_up_with_password(
            email="a@b.c", password="pw", redirect_to="http://127.0.0.1:9/cb", code_challenge="c"
        )
        == session
    )
    request = immediate.requests[0]
    assert request.url.params["redirect_to"] == "http://127.0.0.1:9/cb"
    assert json.loads(request.content) == {
        "email": "a@b.c",
        "password": "pw",
        "code_challenge": "c",
        "code_challenge_method": "s256",
    }

    confirm = _Supabase({("POST", "/auth/v1/signup"): httpx2.Response(200, json={"id": "u1", "email": "a@b.c"})})
    assert (
        await confirm.client().sign_up_with_password(email="a@b.c", password="pw", redirect_to="x", code_challenge="c")
        is None
    )


@pytest.mark.asyncio
async def test_a_weak_password_is_a_rejection() -> None:
    supabase = _Supabase(
        {
            ("POST", "/auth/v1/signup"): httpx2.Response(
                422,
                json={
                    "error_code": "weak_password",
                    "msg": "Password should be at least 6 characters.",
                },
            ),
        }
    )

    with pytest.raises(SupabaseAuthError) as weak:
        await supabase.client().sign_up_with_password(email="a@b.c", password="pw", redirect_to="x", code_challenge="c")
    assert weak.value.rejected and "at least 6" in weak.value.message


@pytest.mark.asyncio
async def test_a_gated_email_surfaces_the_waitlist_message() -> None:
    supabase = _Supabase({
        ("POST", "/auth/v1/otp"): httpx2.Response(403, json={"msg": "Cairnly is invite-only for now."}),
    })

    with pytest.raises(SupabaseAuthError) as gated:
        await supabase.client().send_magic_link(email="a@b.c", redirect_to="x", code_challenge="c")
    assert gated.value.rejected and "invite-only" in gated.value.message


@pytest.mark.asyncio
async def test_rpc_runs_as_the_user_or_the_service_role() -> None:
    supabase = _Supabase({("POST", "/rest/v1/rpc/list_api_keys"): httpx2.Response(200, json={"api_keys": []})})
    client = supabase.client(service_role_key="service")

    assert await client.rpc("list_api_keys", access_token="at") == {"api_keys": []}
    await client.rpc("list_api_keys", service_role=True)

    as_user, as_service = supabase.requests
    assert as_user.headers["authorization"] == "Bearer at" and as_user.headers["apikey"] == "anon"
    assert as_service.headers["authorization"] == "Bearer service" and as_service.headers["apikey"] == "service"


@pytest.mark.asyncio
async def test_service_role_rpc_needs_the_key() -> None:
    with pytest.raises(RuntimeError):
        await SupabaseAuthClient(url="http://s", anon_key="anon").rpc("validate_api_key", service_role=True)


def test_supabase_user_maps_to_the_cairnly_user_shape() -> None:
    user = to_cairnly_user({
        "id": "6f1c",
        "email": "ada@example.com",
        "user_metadata": {"full_name": "Ada Lovelace", "user_name": "ada", "avatar_url": "https://a/x.png"},
        "app_metadata": {"provider": "github", "roles": ["admin"], "team_id": "t1"},
    })

    assert user == {
        "id": "6f1c",
        "email": "ada@example.com",
        "name": "Ada Lovelace",
        "display_name": "Ada Lovelace",
        "username": "ada",
        "avatar_url": "https://a/x.png",
        "roles": ["admin"],
        "team_id": "t1",
        "provider": "github",
    }


def test_an_email_only_user_is_named_after_the_email() -> None:
    user = to_cairnly_user({"id": "u", "email": "grace@example.com", "user_metadata": {}, "app_metadata": {}})

    assert user["name"] == "grace" and user["username"] == "grace"
    assert user["roles"] == [] and user["team_id"] is None


def test_session_expiry_and_claims_come_from_the_session_or_token() -> None:
    token = _jwt({"exp": 1_900_000_100, "session_id": "s1"})

    assert jwt_claims(token)["session_id"] == "s1"
    assert jwt_claims("not-a-jwt") == {}
    assert session_expires_at({"expires_at": 1_900_000_000}) == 1_900_000_000
    assert session_expires_at({"access_token": token}) == 1_900_000_100


def test_sign_in_page_offers_both_providers_and_email_and_escapes_messages() -> None:
    page = render_sign_in_page(start_url="/api/auth/start", hidden_fields={"state": "s1"}, error="<bad>")

    assert "/api/auth/start?state=s1&amp;provider=github" in page
    assert "/api/auth/start?state=s1&amp;provider=google" in page
    assert 'name="email"' in page and 'name="state" value="s1"' in page
    assert 'name="password"' in page
    assert 'name="intent" value="password"' in page and 'name="intent" value="signup"' in page
    assert "&lt;bad&gt;" in page and "<bad>" not in page
