"""Tests for RuntimeBearerAuth (httpx middleware) and the AuthFacade
gating that backs the whoami flip when the store clears."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import httpx2
import pytest
from local_runtime.gateway.auth import RuntimeBearerAuth
from local_runtime.gateway.proxy import GatewayProxy, GatewayProxyError


def _fake_auth(token: str | None, *, session_valid: bool = True) -> MagicMock:
    auth = MagicMock()
    auth.load_access_token = AsyncMock(return_value=token)
    auth.refresh_authenticated_user = AsyncMock(
        return_value={"id": "u1"} if session_valid else None
    )
    auth.force_refresh_access_token = AsyncMock(return_value=token)
    auth.clear_auth_payload = AsyncMock()
    auth.store = MagicMock()
    auth.store.clear = AsyncMock()
    return auth


class TestRuntimeBearerAuth:
    @pytest.mark.asyncio
    async def test_attaches_bearer_when_token_present(self) -> None:
        auth = _fake_auth("tok_xyz")

        async def handler(request: httpx2.Request) -> httpx2.Response:
            assert request.headers["Authorization"] == "Bearer tok_xyz"
            return httpx2.Response(200, json={"ok": True})

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            response = await client.get("https://example.invalid/x")

        assert response.status_code == 200
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()

    @pytest.mark.asyncio
    async def test_no_header_when_token_missing(self) -> None:
        auth = _fake_auth(None)
        captured: dict[str, str] = {}

        async def handler(request: httpx2.Request) -> httpx2.Response:
            captured["auth"] = request.headers.get("Authorization", "")
            return httpx2.Response(200)

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            await client.get("https://example.invalid/x")

        assert captured["auth"] == ""
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()

    @pytest.mark.asyncio
    async def test_valid_session_preserves_feature_scoped_401(self) -> None:
        auth = _fake_auth("tok_valid")
        seen_headers: list[str] = []

        async def handler(request: httpx2.Request) -> httpx2.Response:
            seen_headers.append(request.headers.get("Authorization", ""))
            return httpx2.Response(401, json={"detail": "GitLab token expired."})

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            response = await client.get("https://example.invalid/x")

        assert response.status_code == 401
        assert seen_headers == ["Bearer tok_valid"]
        auth.refresh_authenticated_user.assert_awaited_once_with(force=True)
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()

    @pytest.mark.asyncio
    async def test_expired_session_is_confirmed_without_retrying_same_token(self) -> None:
        auth = _fake_auth("tok_expired", session_valid=False)
        seen_headers: list[str] = []

        async def handler(request: httpx2.Request) -> httpx2.Response:
            seen_headers.append(request.headers.get("Authorization", ""))
            return httpx2.Response(401, json={"detail": "Missing bearer token."})

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            response = await client.get("https://example.invalid/x")

        assert response.status_code == 401
        assert seen_headers == ["Bearer tok_expired"]
        auth.refresh_authenticated_user.assert_awaited_once_with(force=True)
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()

    @pytest.mark.asyncio
    async def test_does_not_clear_when_no_token_was_sent(self) -> None:
        auth = _fake_auth(None)

        async def handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(401)

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            await client.get("https://example.invalid/x")

        auth.refresh_authenticated_user.assert_not_called()
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()

    @pytest.mark.asyncio
    async def test_does_not_validate_or_clear_on_403_response(self) -> None:
        auth = _fake_auth("tok_ok")

        async def handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(403)

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handler), auth=RuntimeBearerAuth(auth)
        ) as client:
            await client.get("https://example.invalid/x")

        auth.refresh_authenticated_user.assert_not_called()
        auth.force_refresh_access_token.assert_not_called()
        auth.clear_auth_payload.assert_not_called()
        auth.store.clear.assert_not_called()


class _CountingAuthStore:
    def __init__(self, payload: dict[str, object] | None) -> None:
        self.payload = payload
        self.load_calls = 0
        self.clear_calls = 0

    async def load(self, provider: str = "supabase") -> dict[str, object] | None:
        self.load_calls += 1
        await asyncio.sleep(0.01)
        return dict(self.payload) if self.payload is not None else None

    async def save(self, auth_payload: dict[str, object], provider: str = "supabase") -> None:
        self.payload = dict(auth_payload)

    async def clear(self, provider: str = "supabase") -> None:
        self.clear_calls += 1
        self.payload = None


class TestAuthFacadeCache:
    @pytest.mark.asyncio
    async def test_file_backed_auth_reads_once_until_invalidated(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        await facade.store.save({"session_token": "tok_file", "user": {"id": "u1"}})
        load = AsyncMock(wraps=facade.store.load)
        facade.store.load = load

        assert await facade.load_access_token() == "tok_file"
        assert await facade.load_access_token() == "tok_file"
        assert load.await_count == 1

        await facade.invalidate_auth_cache()
        assert await facade.load_access_token() == "tok_file"
        assert load.await_count == 2

    @pytest.mark.asyncio
    async def test_sqlite_backed_auth_reads_once_until_invalidated(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        scoped_settings = runtime_settings.model_copy(
            update={"auth_path": None, "scope_user_id": "u1"}
        )
        facade = AuthFacade(scoped_settings, tmp_db, session_factory=tmp_session_factory)
        await facade.store.save({"session_token": "tok_sqlite", "user": {"id": "u1"}})
        load = AsyncMock(wraps=facade.store.load)
        facade.store.load = load

        assert await facade.load_access_token() == "tok_sqlite"
        assert await facade.load_access_token() == "tok_sqlite"
        assert load.await_count == 1

        await facade.invalidate_auth_cache()
        assert await facade.load_access_token() == "tok_sqlite"
        assert load.await_count == 2

    @pytest.mark.asyncio
    async def test_concurrent_first_reads_are_coalesced(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        store = _CountingAuthStore({"session_token": "tok_parallel", "user": {"id": "u1"}})
        facade.store = store

        tokens = await asyncio.gather(*(facade.load_access_token() for _ in range(50)))

        assert tokens == ["tok_parallel"] * 50
        assert store.load_calls == 1

    @pytest.mark.asyncio
    async def test_save_and_logout_keep_cache_coherent(
        self, runtime_settings, tmp_db, tmp_session_factory, fake_supabase
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)

        await facade.save_auth_payload({"session_token": "tok_login", "user": {"id": "u1"}})
        assert await facade.load_access_token() == "tok_login"

        await facade.logout()

        (sign_out,) = fake_supabase.calls("POST", "/auth/v1/logout")
        assert sign_out.headers["authorization"] == "Bearer tok_login"
        assert await facade.load_access_token() is None

    @pytest.mark.asyncio
    async def test_whoami_uses_cached_user_until_validation_ttl_expires(
        self, runtime_settings, tmp_db, tmp_session_factory, fake_supabase
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        fake_supabase.sign_in("u1", access_token="tok_cached")
        fake_supabase.users["tok_cached"]["email"] = "new@example.com"
        await facade.save_auth_payload(
            {"session_token": "tok_cached", "user": {"id": "u1", "email": "old@example.com"}}
        )

        assert await facade.refresh_authenticated_user() == {
            "id": "u1",
            "email": "old@example.com",
        }
        assert await facade.refresh_authenticated_user() == {
            "id": "u1",
            "email": "old@example.com",
        }
        assert fake_supabase.calls("GET", "/auth/v1/user") == []

        assert facade._auth_user_validated_at is not None
        facade._auth_user_validated_at -= facade.auth_validation_ttl_seconds + 1

        refreshed = await facade.refresh_authenticated_user()
        assert refreshed is not None
        assert (refreshed["id"], refreshed["email"]) == ("u1", "new@example.com")
        (validation,) = fake_supabase.calls("GET", "/auth/v1/user")
        assert validation.headers["authorization"] == "Bearer tok_cached"

    @pytest.mark.asyncio
    async def test_failed_validation_clears_persistence_and_cache(
        self, runtime_settings, tmp_db, tmp_session_factory, fake_supabase
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        # Supabase does not know tok_bad: GET /auth/v1/user answers 401.
        await facade.save_auth_payload({"session_token": "tok_bad", "user": {"id": "u1"}})
        assert facade._auth_user_validated_at is not None
        facade._auth_user_validated_at -= facade.auth_validation_ttl_seconds + 1

        assert await facade.refresh_authenticated_user() is None
        assert await facade.load_access_token() is None


class TestGatewayProxyAuthRetry:
    @pytest.mark.asyncio
    async def test_provider_credential_timeout_does_not_change_other_requests(self, runtime_settings):
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value="test-session")
        timeouts = []

        def handler(request):
            timeouts.append(request.extensions["timeout"]["read"])
            return httpx2.Response(200, json={})

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler), timeout=30)
        try:
            await gateway.request_json(method="POST", path="/v1/store/providers/example/credential",
                                       gateway_url="https://gateway.invalid", timeout_seconds=70)
            await gateway.request_json(method="GET", path="/llm/v1/models", gateway_url="https://gateway.invalid")
            assert timeouts == [70, 30]
        finally:
            await gateway.aclose()

    @pytest.mark.asyncio
    async def test_expired_session_returns_typed_authentication_failure(
        self, runtime_settings
    ) -> None:
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value="tok_expired")
        auth.refresh_authenticated_user = AsyncMock(return_value=None)
        auth.clear_auth_payload = AsyncMock()
        seen_headers: list[str] = []

        async def handler(request: httpx2.Request) -> httpx2.Response:
            seen_headers.append(request.headers.get("Authorization", ""))
            return httpx2.Response(401, json={"detail": "bad token"})

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            with pytest.raises(GatewayProxyError) as exc_info:
                await gateway.request_json(
                    method="GET",
                    path="/v1/test",
                    gateway_url="https://gateway.invalid",
                )
        finally:
            await gateway.aclose()

        assert seen_headers == ["Bearer tok_expired"]
        auth.refresh_authenticated_user.assert_awaited_once_with(force=True)
        auth.clear_auth_payload.assert_not_called()
        assert exc_info.value.status_code == 401
        assert exc_info.value.code == "session_expired"

    @pytest.mark.asyncio
    async def test_valid_session_preserves_generic_upstream_401(
        self, runtime_settings
    ) -> None:
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value="tok_valid")
        auth.refresh_authenticated_user = AsyncMock(return_value={"id": "u1"})
        auth.clear_auth_payload = AsyncMock()

        async def handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(401, json={"detail": "GitLab token expired"})

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            with pytest.raises(httpx2.HTTPStatusError):
                await gateway.request_json(
                    method="GET",
                    path="/v1/test",
                    gateway_url="https://gateway.invalid",
                )
        finally:
            await gateway.aclose()

        auth.refresh_authenticated_user.assert_awaited_once_with(force=True)
        auth.clear_auth_payload.assert_not_called()

    @pytest.mark.asyncio
    async def test_forbidden_response_never_mutates_auth(self, runtime_settings) -> None:
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value="tok_valid")
        auth.refresh_authenticated_user = AsyncMock(return_value={"id": "u1"})
        auth.clear_auth_payload = AsyncMock()

        async def handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(403, json={"detail": "Forbidden"})

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            with pytest.raises(httpx2.HTTPStatusError):
                await gateway.request_json(
                    method="GET",
                    path="/v1/test",
                    gateway_url="https://gateway.invalid",
                )
        finally:
            await gateway.aclose()

        auth.refresh_authenticated_user.assert_not_called()
        auth.clear_auth_payload.assert_not_called()

    @pytest.mark.asyncio
    async def test_request_bytes_streams_with_auth_and_caps_the_size(self, runtime_settings) -> None:
        auth = _fake_auth("tok_valid")
        seen: list[tuple[str, str]] = []

        async def handler(request: httpx2.Request) -> httpx2.Response:
            seen.append((str(request.url), request.headers.get("Authorization", "")))
            return httpx2.Response(200, content=b"x" * 10)

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            data = await gateway.request_bytes(path="/v1/a", max_bytes=10, gateway_url="https://gateway.invalid")
            with pytest.raises(GatewayProxyError) as exc_info:
                await gateway.request_bytes(path="/v1/a", max_bytes=9, gateway_url="https://gateway.invalid")
        finally:
            await gateway.aclose()

        assert data == b"x" * 10
        assert seen[0] == ("https://gateway.invalid/v1/a", "Bearer tok_valid")
        assert exc_info.value.code == "response_too_large"

    @pytest.mark.asyncio
    async def test_request_bytes_handles_401_like_request_json(self, runtime_settings) -> None:
        async def handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(401, json={"detail": "bad token"})

        for session_valid, expected in ((False, GatewayProxyError), (True, httpx2.HTTPStatusError)):
            auth = _fake_auth("tok", session_valid=session_valid)
            gateway = GatewayProxy(runtime_settings, auth)
            gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
            try:
                with pytest.raises(expected):
                    await gateway.request_bytes(path="/v1/a", max_bytes=100, gateway_url="https://gateway.invalid")
            finally:
                await gateway.aclose()
            auth.refresh_authenticated_user.assert_awaited_once_with(force=True)
            auth.clear_auth_payload.assert_not_called()

    @pytest.mark.asyncio
    async def test_connect_timeout_becomes_gateway_timeout(self, runtime_settings) -> None:
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value="tok")

        async def handler(request: httpx2.Request) -> httpx2.Response:
            raise httpx2.ConnectTimeout("connect timed out", request=request)

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            with pytest.raises(GatewayProxyError) as exc_info:
                await gateway.request_json(
                    method="GET",
                    path="/llm/v1/models",
                    gateway_url="https://gateway.invalid",
                )
        finally:
            await gateway.aclose()

        exc = exc_info.value
        assert exc.status_code == 504
        assert exc.code == "gateway_timeout"
        assert exc.method == "GET"
        assert exc.url == "https://gateway.invalid/llm/v1/models"

    @pytest.mark.asyncio
    async def test_connect_error_becomes_gateway_unreachable(self, runtime_settings) -> None:
        auth = MagicMock()
        auth.load_access_token = AsyncMock(return_value=None)

        async def handler(request: httpx2.Request) -> httpx2.Response:
            raise httpx2.ConnectError("connect failed", request=request)

        gateway = GatewayProxy(runtime_settings, auth)
        gateway._client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        try:
            with pytest.raises(GatewayProxyError) as exc_info:
                await gateway.request_json(
                    method="GET",
                    path="/llm/v1/models",
                    gateway_url="https://gateway.invalid",
                )
        finally:
            await gateway.aclose()

        exc = exc_info.value
        assert exc.status_code == 503
        assert exc.code == "gateway_unreachable"


class TestAuthFacadeWhoamiGating:
    """When the access token is missing, whoami must report logged-out
    even if a stale user blob is still in the store. This is what makes
    the UI flip after RuntimeBearerAuth clears on 401."""

    @pytest.mark.asyncio
    async def test_get_authenticated_user_returns_none_without_token(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)

        # Cached user but no access_token — should report logged-out.
        await facade.store.save({"user": {"id": "u1", "email": "u@example.com"}})

        assert await facade.get_authenticated_user() is None

    @pytest.mark.asyncio
    async def test_refresh_authenticated_user_returns_none_without_token(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        await facade.store.save({"user": {"id": "u1", "email": "u@example.com"}})

        assert await facade.refresh_authenticated_user() is None

    @pytest.mark.asyncio
    async def test_get_authenticated_user_returns_user_when_token_present(
        self, runtime_settings, tmp_db, tmp_session_factory
    ) -> None:
        from local_runtime.auth.facade import AuthFacade

        facade = AuthFacade(runtime_settings, tmp_db, session_factory=tmp_session_factory)
        await facade.store.save(
            {"access_token": "tok", "user": {"id": "u1", "email": "u@example.com"}}
        )

        user = await facade.get_authenticated_user()
        assert user == {"id": "u1", "email": "u@example.com"}
