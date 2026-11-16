"""A fake Supabase Auth server for runtime tests.

``FakeSupabase`` answers the Supabase Auth endpoints the runtime calls through
an ``httpx2.MockTransport`` and records every request. Install it with the
``fake_supabase`` fixture (tests/conftest.py), which replaces the HTTP client
factory ``AuthFacade`` hands its ``SupabaseAuthClient``.

By default:
- ``GET /auth/v1/user`` returns the user registered for the bearer token
  (``fake.users[token]``) and 401 for any other token;
- ``POST /auth/v1/token`` (refresh or PKCE exchange) issues a fresh session for
  a known refresh token or auth code and refuses anything else with 400;
- ``POST /auth/v1/otp`` accepts the email;
- ``POST /auth/v1/logout`` returns 204.

Override any route with ``fake.route(method, path, handler)``; a handler takes
the ``httpx2.Request`` and returns (or awaits to) an ``httpx2.Response``, or
raises a transport error to simulate an outage.
"""

from __future__ import annotations

import inspect
import itertools
import json
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2

SUPABASE_URL = "http://supabase.test"
SUPABASE_ANON_KEY = "anon-key"

Handler = Callable[[httpx2.Request], httpx2.Response | Awaitable[httpx2.Response]]


def supabase_user(user_id: str, *, email: str | None = None, name: str | None = None) -> dict[str, Any]:
    return {
        "id": user_id,
        "email": email or f"{user_id}@example.com",
        "user_metadata": {"full_name": name} if name else {},
        "app_metadata": {"provider": "github"},
    }


class FakeSupabase:
    def __init__(self) -> None:
        self.requests: list[httpx2.Request] = []
        #: access token -> Supabase user returned by GET /auth/v1/user.
        self.users: dict[str, dict[str, Any]] = {}
        #: refresh token -> user id, for grant_type=refresh_token.
        self.refresh_tokens: dict[str, str] = {}
        #: PKCE auth code -> (code verifier, user id), for grant_type=pkce.
        self.auth_codes: dict[str, tuple[str | None, str]] = {}
        #: email -> (password, user id), for grant_type=password and sign-up.
        self.passwords: dict[str, tuple[str, str]] = {}
        #: When true, sign-up returns the new user without a session.
        self.confirm_signups = False
        self.expires_in = 3600
        self._serial = itertools.count(1)
        self._routes: dict[tuple[str, str], Handler] = {
            ("GET", "/auth/v1/user"): self._get_user,
            ("POST", "/auth/v1/token"): self._token,
            ("POST", "/auth/v1/otp"): lambda _request: httpx2.Response(200, json={}),
            ("POST", "/auth/v1/signup"): self._signup,
            ("POST", "/auth/v1/logout"): lambda _request: httpx2.Response(204),
        }

    # -- Setup -----------------------------------------------------------------

    def route(self, method: str, path: str, handler: Handler) -> None:
        self._routes[(method, path)] = handler

    def sign_in(self, user_id: str, *, access_token: str, refresh_token: str | None = None) -> None:
        """Make ``access_token`` (and ``refresh_token``) valid for ``user_id``."""
        self.users[access_token] = supabase_user(user_id)
        if refresh_token:
            self.refresh_tokens[refresh_token] = user_id

    def add_password_user(self, email: str, password: str, user_id: str) -> None:
        """Let ``email`` sign in with ``password`` as ``user_id``."""
        self.passwords[email] = (password, user_id)

    def issue_code(self, code: str, user_id: str, *, verifier: str | None = None) -> None:
        """Accept PKCE auth ``code`` (with ``verifier`` when given) for ``user_id``."""
        self.auth_codes[code] = (verifier, user_id)

    def client_factory(self, **kwargs: Any) -> httpx2.AsyncClient:
        """Drop-in for ``make_http_client``."""
        return httpx2.AsyncClient(transport=httpx2.MockTransport(self._handle), **kwargs)

    # -- Inspection ------------------------------------------------------------

    def calls(self, method: str, path: str, *, grant_type: str | None = None) -> list[httpx2.Request]:
        return [
            request
            for request in self.requests
            if request.method == method
            and request.url.path == path
            and (grant_type is None or request.url.params.get("grant_type") == grant_type)
        ]

    def refreshes(self) -> list[httpx2.Request]:
        return self.calls("POST", "/auth/v1/token", grant_type="refresh_token")

    # -- Server ----------------------------------------------------------------

    async def _handle(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        handler = self._routes.get((request.method, request.url.path))
        if handler is None:
            raise AssertionError(f"unexpected Supabase request {request.method} {request.url}")
        response = handler(request)
        if inspect.isawaitable(response):
            response = await response
        return response

    def _get_user(self, request: httpx2.Request) -> httpx2.Response:
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        user = self.users.get(token)
        if user is None:
            return httpx2.Response(401, json={"code": 401, "msg": "invalid JWT"})
        return httpx2.Response(200, json=user)

    def session_for(self, user_id: str) -> dict[str, Any]:
        """Issue a new session for ``user_id`` and make its tokens valid."""
        serial = next(self._serial)
        access_token = f"access-{user_id}-{serial}"
        refresh_token = f"refresh-{user_id}-{serial}"
        self.sign_in(user_id, access_token=access_token, refresh_token=refresh_token)
        return {
            "access_token": access_token,
            "refresh_token": refresh_token,
            "token_type": "bearer",
            "expires_in": self.expires_in,
            "expires_at": int(time.time()) + self.expires_in,
            "user": self.users[access_token],
        }

    def _token(self, request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content or b"{}")
        grant_type = request.url.params.get("grant_type")
        if grant_type == "refresh_token":
            # Refresh tokens rotate: a spent one is refused.
            user_id = self.refresh_tokens.pop(str(body.get("refresh_token")), None)
            if user_id is None:
                return httpx2.Response(
                    400,
                    json={"error_code": "refresh_token_not_found", "msg": "Invalid Refresh Token"},
                )
            return httpx2.Response(200, json=self.session_for(user_id))
        if grant_type == "pkce":
            entry = self.auth_codes.pop(str(body.get("auth_code")), None)
            if entry is None or (entry[0] is not None and entry[0] != body.get("code_verifier")):
                return httpx2.Response(
                    400,
                    json={"error_code": "flow_state_not_found", "msg": "invalid flow state"},
                )
            return httpx2.Response(200, json=self.session_for(entry[1]))
        if grant_type == "password":
            entry = self.passwords.get(str(body.get("email")))
            if entry is None or entry[0] != body.get("password"):
                return httpx2.Response(
                    400,
                    json={"error_code": "invalid_credentials", "msg": "Invalid login credentials"},
                )
            return httpx2.Response(200, json=self.session_for(entry[1]))
        return httpx2.Response(400, json={"msg": f"unsupported grant_type {grant_type}"})

    def _signup(self, request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content or b"{}")
        email = str(body.get("email"))
        if email in self.passwords:
            return httpx2.Response(422, json={"error_code": "user_already_exists", "msg": "User already registered"})
        user_id = f"user-{next(self._serial)}"
        self.add_password_user(email, str(body.get("password")), user_id)
        if self.confirm_signups:
            return httpx2.Response(200, json=supabase_user(user_id, email=email))
        return httpx2.Response(200, json=self.session_for(user_id))
