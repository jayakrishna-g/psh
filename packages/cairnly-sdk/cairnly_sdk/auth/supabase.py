"""Supabase Auth client shared by the runtime, web-client and admin.

Supabase owns sign-in (GitHub, Google, email magic link) and sessions. Cairnly
first-party clients sign in with the PKCE flow:

1. ``new_pkce_pair()``, keeping the verifier server-side;
2. send the browser to ``authorize_url(...)`` (OAuth) or call
   ``send_magic_link(...)`` (email). Both return to ``redirect_to?code=...``;
3. ``exchange_code(code, verifier)`` returns a session: an access token (a
   short-lived JWT), a refresh token and the Supabase user;
4. ``refresh(refresh_token)`` before the access token expires.

Refresh tokens rotate, and Supabase signs out every holder of a session when a
spent refresh token is replayed. So exactly one process may refresh a given
session; any other holder must only ever be handed access tokens.

``to_cairnly_user`` maps a Supabase user to the user shape every Cairnly service uses.
It mirrors ``cairnly_private.cairnly_user`` in ``supabase/migrations``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import time
from collections.abc import Callable, Mapping
from typing import Any
from urllib.parse import urlencode

import httpx2

OAUTH_PROVIDERS: tuple[str, ...] = ("github", "google")

#: Statuses with which Supabase refuses an access token: bad or expired JWT
#: (401), signed-out session or banned user (403), deleted user (404).
_REJECTED_TOKEN_STATUSES = frozenset({401, 403, 404})
#: Statuses with which Supabase refuses a refresh token or an auth code.
_REJECTED_GRANT_STATUSES = frozenset({400, 401, 403, 404})


class SupabaseAuthError(RuntimeError):
    """A request Supabase answered with an error.

    ``rejected`` is true when Supabase definitively refused the credential
    (as opposed to being unreachable or failing), so callers know whether to
    sign the user out.
    """

    def __init__(self, status_code: int, message: str, *, code: str | None = None, rejected: bool = False):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.code = code
        self.rejected = rejected


def _urlsafe(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def new_pkce_pair() -> tuple[str, str]:
    """Return ``(code_verifier, code_challenge)`` for the S256 method."""

    verifier = _urlsafe(secrets.token_bytes(48))
    challenge = _urlsafe(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


def _non_empty(*values: Any) -> str | None:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def to_cairnly_user(user: Mapping[str, Any]) -> dict[str, Any]:
    """Map a Supabase user object to the Cairnly user shape."""

    meta = user.get("user_metadata") if isinstance(user.get("user_metadata"), Mapping) else {}
    app = user.get("app_metadata") if isinstance(user.get("app_metadata"), Mapping) else {}
    email = _non_empty(user.get("email"))
    local_part = email.split("@", 1)[0] if email else None
    name = _non_empty(meta.get("full_name"), meta.get("name"), local_part)
    roles = app.get("roles")
    return {
        "id": str(user.get("id") or ""),
        "email": email,
        "name": name,
        "display_name": name,
        "username": _non_empty(meta.get("user_name"), meta.get("preferred_username"), local_part),
        "avatar_url": _non_empty(meta.get("avatar_url"), meta.get("picture")),
        "roles": [str(role) for role in roles] if isinstance(roles, list) else [],
        "team_id": _non_empty(app.get("team_id")),
        "provider": _non_empty(app.get("provider")),
    }


def jwt_claims(access_token: str) -> dict[str, Any]:
    """Decode an access token's claims WITHOUT verifying it.

    Only for reading metadata (expiry, session id) of a token that Supabase
    has issued or accepted; never for deciding who the caller is.
    """

    try:
        payload = access_token.split(".")[1]
        padded = payload + "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded))
    except (IndexError, ValueError):
        return {}
    return claims if isinstance(claims, dict) else {}


def session_expires_at(session: Mapping[str, Any]) -> int | None:
    """Unix time at which a session's access token expires."""

    expires_at = session.get("expires_at")
    if isinstance(expires_at, int | float):
        return int(expires_at)
    expires_in = session.get("expires_in")
    if isinstance(expires_in, int | float):
        return int(time.time() + expires_in)
    exp = jwt_claims(str(session.get("access_token") or "")).get("exp")
    return int(exp) if isinstance(exp, int | float) else None


def _error_from(response: httpx2.Response, *, rejected_statuses: frozenset[int]) -> SupabaseAuthError:
    code: str | None = None
    message = f"Supabase returned HTTP {response.status_code}"
    try:
        body = response.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        code = _non_empty(body.get("error_code"), body.get("code"), body.get("error"))
        message = (
            _non_empty(body.get("msg"), body.get("message"), body.get("error_description"), body.get("hint"))
            or message
        )
    return SupabaseAuthError(
        response.status_code,
        message,
        code=code,
        rejected=response.status_code in rejected_statuses,
    )


class SupabaseAuthClient:
    """Thin async client for Supabase Auth (GoTrue) and PostgREST RPCs."""

    def __init__(
        self,
        *,
        url: str,
        anon_key: str,
        service_role_key: str | None = None,
        timeout_seconds: float = 10.0,
        http_client_factory: Callable[..., httpx2.AsyncClient] | None = None,
    ) -> None:
        self.url = (url or "").rstrip("/")
        self.anon_key = anon_key or ""
        self.service_role_key = service_role_key or None
        self.timeout_seconds = timeout_seconds
        self._http_client_factory = http_client_factory or httpx2.AsyncClient

    @property
    def configured(self) -> bool:
        return bool(self.url and self.anon_key)

    def _client(self) -> httpx2.AsyncClient:
        return self._http_client_factory(timeout=httpx2.Timeout(self.timeout_seconds, read=30.0))

    def _headers(self, bearer: str | None = None, *, key: str | None = None) -> dict[str, str]:
        api_key = key or self.anon_key
        return {
            "apikey": api_key,
            "Authorization": f"Bearer {bearer or api_key}",
        }

    # -- Sign-in ---------------------------------------------------------------

    def authorize_url(self, *, provider: str, redirect_to: str, code_challenge: str) -> str:
        """URL that starts an OAuth sign-in with ``provider``."""

        if provider not in OAUTH_PROVIDERS:
            raise ValueError(f"unsupported sign-in provider: {provider}")
        query = urlencode(
            {
                "provider": provider,
                "redirect_to": redirect_to,
                "code_challenge": code_challenge,
                "code_challenge_method": "s256",
            }
        )
        return f"{self.url}/auth/v1/authorize?{query}"

    async def send_magic_link(self, *, email: str, redirect_to: str, code_challenge: str) -> None:
        """Email a sign-in link that returns to ``redirect_to?code=...``.

        Raises ``SupabaseAuthError`` when Supabase refuses, for example when the
        sign-up gate turns away an address that is not approved yet.
        """

        async with self._client() as client:
            response = await client.post(
                f"{self.url}/auth/v1/otp",
                params={"redirect_to": redirect_to},
                json={
                    "email": email,
                    "create_user": True,
                    "code_challenge": code_challenge,
                    "code_challenge_method": "s256",
                },
                headers=self._headers(),
            )
        if response.status_code >= 400:
            raise _error_from(response, rejected_statuses=frozenset({400, 403, 422}))

    async def _token(self, grant_type: str, body: dict[str, Any]) -> dict[str, Any]:
        async with self._client() as client:
            response = await client.post(
                f"{self.url}/auth/v1/token",
                params={"grant_type": grant_type},
                json=body,
                headers=self._headers(),
            )
        if response.status_code != 200:
            raise _error_from(response, rejected_statuses=_REJECTED_GRANT_STATUSES)
        session = response.json()
        if not isinstance(session, dict) or not session.get("access_token"):
            raise SupabaseAuthError(502, "Supabase returned a session without an access token")
        return session

    async def sign_in_with_password(self, *, email: str, password: str) -> dict[str, Any]:
        """Sign in with an email and password and return the session.

        Wrong credentials raise a rejected ``SupabaseAuthError``.
        """

        return await self._token("password", {"email": email, "password": password})

    async def sign_up_with_password(
        self, *, email: str, password: str, redirect_to: str, code_challenge: str
    ) -> dict[str, Any] | None:
        """Create an account with an email and password.

        Returns the session when Supabase signs the new user in straight away,
        or None when the address must be confirmed first. The confirmation link
        returns to ``redirect_to?code=...`` like a magic link. Raises
        ``SupabaseAuthError`` when Supabase refuses, for example for a weak
        password, a taken address, or the sign-up gate.
        """

        async with self._client() as client:
            response = await client.post(
                f"{self.url}/auth/v1/signup",
                params={"redirect_to": redirect_to},
                json={
                    "email": email,
                    "password": password,
                    "code_challenge": code_challenge,
                    "code_challenge_method": "s256",
                },
                headers=self._headers(),
            )
        if response.status_code >= 400:
            raise _error_from(response, rejected_statuses=frozenset({400, 403, 422}))
        body = response.json()
        if isinstance(body, dict) and body.get("access_token"):
            return body
        return None

    async def exchange_code(self, *, auth_code: str, code_verifier: str) -> dict[str, Any]:
        """Turn a PKCE auth code into a session."""

        return await self._token("pkce", {"auth_code": auth_code, "code_verifier": code_verifier})

    async def refresh(self, refresh_token: str) -> dict[str, Any]:
        """Exchange a refresh token for a new session (the old token is spent)."""

        return await self._token("refresh_token", {"refresh_token": refresh_token})

    # -- Sessions --------------------------------------------------------------

    async def get_user(self, access_token: str) -> dict[str, Any] | None:
        """The Supabase user for an access token, or None if Supabase refuses it.

        Network failures and 5xx responses raise, so callers can tell an
        outage from a signed-out session.
        """

        async with self._client() as client:
            response = await client.get(f"{self.url}/auth/v1/user", headers=self._headers(access_token))
        if response.status_code in _REJECTED_TOKEN_STATUSES:
            return None
        if response.status_code != 200:
            raise _error_from(response, rejected_statuses=frozenset())
        user = response.json()
        return user if isinstance(user, dict) and user.get("id") else None

    async def sign_out(self, access_token: str, *, scope: str = "local") -> None:
        """Sign out the session behind ``access_token`` (``scope="global"``: all)."""

        async with self._client() as client:
            response = await client.post(
                f"{self.url}/auth/v1/logout",
                params={"scope": scope},
                headers=self._headers(access_token),
            )
        # Already signed out is fine.
        if response.status_code >= 400 and response.status_code not in _REJECTED_TOKEN_STATUSES:
            raise _error_from(response, rejected_statuses=frozenset())

    # -- Database functions ----------------------------------------------------

    async def rpc(
        self,
        name: str,
        args: Mapping[str, Any] | None = None,
        *,
        access_token: str | None = None,
        service_role: bool = False,
    ) -> Any:
        """Call a Postgres function exposed by PostgREST.

        With ``access_token`` it runs as that user; with ``service_role=True``
        it runs with the service-role key (servers only); otherwise as anon.
        """

        if service_role:
            if not self.service_role_key:
                raise RuntimeError("SUPABASE_SERVICE_ROLE_KEY is not configured")
            headers = self._headers(key=self.service_role_key)
        else:
            headers = self._headers(access_token)
        async with self._client() as client:
            response = await client.post(
                f"{self.url}/rest/v1/rpc/{name}",
                json=dict(args or {}),
                headers=headers,
            )
        if response.status_code >= 400:
            raise _error_from(response, rejected_statuses=frozenset({401, 403}))
        if not response.content:
            return None
        return response.json()


__all__ = [
    "OAUTH_PROVIDERS",
    "SupabaseAuthClient",
    "SupabaseAuthError",
    "jwt_claims",
    "new_pkce_pair",
    "session_expires_at",
    "to_cairnly_user",
]
