"""Dynamic Cairnly bearer for MR Hub through a remote gateway.

MR Hub's gateway route needs the caller's Cairnly access token. It used to be baked
into the pooled transport at agent build, so the only thing that ever refreshed
it was the 5-minute idle rebuild — which is why agents could not live longer.
``CairnlyBearerAuth`` resolves the CURRENT token per request instead, scoped to the
transport's user (never another user's token after an account switch), and
the pool fingerprint stops churning on token rotation.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx2
import local_runtime.mcp.defaults as defaults_module
import pytest
from local_runtime.auth.facade import AuthFacade
from local_runtime.mcp.defaults import (
    MR_HUB_SERVER_ID,
    RuntimeDefaultMCPServer,
    CairnlyBearerAuth,
)
from local_runtime.settings import RuntimeSettings


def _fetcher(tokens: list[str | None], calls: list[tuple[str | None, bool]] | None = None):
    it = iter(tokens)

    async def fetch(user_id: str | None, *, force: bool = False) -> str | None:
        if calls is not None:
            calls.append((user_id, force))
        try:
            return next(it)
        except StopIteration:
            return tokens[-1]

    return fetch


async def _first(auth: CairnlyBearerAuth) -> tuple[Any, httpx2.Request]:
    request = httpx2.Request("POST", "https://gateway.example/mr-hub/mcp")
    flow = auth.async_auth_flow(request)
    return flow, await flow.__anext__()


@pytest.mark.asyncio
async def test_rotated_token_reaches_the_next_request_without_a_rebuild() -> None:
    auth = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher(["tok-1", "tok-2"]))

    flow1, req1 = await _first(auth)
    assert req1.headers["Authorization"] == "Bearer tok-1"
    with pytest.raises(StopAsyncIteration):
        await flow1.asend(httpx2.Response(200, request=req1))

    flow2, req2 = await _first(auth)
    assert req2.headers["Authorization"] == "Bearer tok-2"


@pytest.mark.asyncio
async def test_no_token_for_this_user_sends_no_bearer() -> None:
    calls: list[tuple[str | None, bool]] = []
    auth = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher([None], calls))

    flow, req = await _first(auth)

    assert "Authorization" not in req.headers
    assert calls == [("u1", False)]  # always asks for THIS transport's user
    with pytest.raises(StopAsyncIteration):
        await flow.asend(httpx2.Response(401, request=req))  # nothing to retry with


@pytest.mark.asyncio
async def test_401_retries_once_when_the_stored_token_changed() -> None:
    calls: list[tuple[str | None, bool]] = []
    auth = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher(["stale", "fresh"], calls))

    flow, req = await _first(auth)
    retry = await flow.asend(httpx2.Response(401, request=req))

    assert retry.headers["Authorization"] == "Bearer fresh"
    assert calls == [("u1", False), ("u1", True)]
    with pytest.raises(StopAsyncIteration):
        await flow.asend(httpx2.Response(200, request=retry))


@pytest.mark.asyncio
async def test_401_with_an_unchanged_token_does_not_retry() -> None:
    auth = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher(["same", "same"]))

    flow, req = await _first(auth)

    with pytest.raises(StopAsyncIteration):
        await flow.asend(httpx2.Response(401, request=req))


def test_remote_mr_hub_transport_resolves_its_bearer_per_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(defaults_module, "resolve_mr_hub_mcp_url", lambda url: "https://gw.example/mcp")
    monkeypatch.setattr(defaults_module, "_uses_remote_gateway", lambda url: True)
    server = next(
        s for s in defaults_module.RUNTIME_DEFAULT_MCP_SERVERS if s.server_id == MR_HUB_SERVER_ID
    )
    bearer = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher(["live"]))

    transport = server.build_toolset(
        authenticated_cairnly_user={"id": "u1", "_cairnly_access_token": "captured"},
        enabled_server_ids={MR_HUB_SERVER_ID},
        cairnly_bearer_auth=bearer,
    )

    # The transport does not carry the captured token: its client resolves
    # the bearer on every request. FastMCP hands the transport's auth to
    # every session's client.
    http = transport.client.transport
    assert http.auth is bearer
    assert "Authorization" not in http.headers


def test_without_dynamic_auth_the_bearer_is_still_baked_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Sync/legacy callers keep the old static behaviour.
    monkeypatch.setattr(defaults_module, "resolve_mr_hub_mcp_url", lambda url: "https://gw.example/mcp")
    monkeypatch.setattr(defaults_module, "_uses_remote_gateway", lambda url: True)
    server: RuntimeDefaultMCPServer = next(
        s for s in defaults_module.RUNTIME_DEFAULT_MCP_SERVERS if s.server_id == MR_HUB_SERVER_ID
    )

    transport = server.build_toolset(
        authenticated_cairnly_user={"id": "u1", "_cairnly_access_token": "captured"},
        enabled_server_ids={MR_HUB_SERVER_ID},
    )

    assert transport.client.transport.headers["Authorization"] == "Bearer captured"
    assert transport.client.transport.auth is None


# ── AuthFacade.access_token_for (the fetcher the runtime wires in) ──────────


def _facade(tmp_path: Path) -> AuthFacade:
    settings = RuntimeSettings(
        supabase_url="https://supabase.test",
        supabase_anon_key="anon-key",
        default_cwd=tmp_path,
        db_path=tmp_path / "t.db",
        auth_path=tmp_path / "auth.json",
    )
    return AuthFacade(settings, db=None, session_factory=None)


@pytest.mark.asyncio
async def test_access_token_is_only_handed_to_the_user_it_belongs_to(tmp_path: Path) -> None:
    facade = _facade(tmp_path)
    await facade.save_auth_payload({"session_token": "t-1", "user": {"id": "u1"}})

    assert await facade.access_token_for("u1") == "t-1"
    assert await facade.access_token_for("u2") is None
    assert await facade.access_token_for(None) is None
    assert await facade.authenticated_user_id() == "u1"

    # Account switch: the old user's transports now get nothing.
    await facade.save_auth_payload({"session_token": "t-2", "user": {"id": "u2"}})
    assert await facade.access_token_for("u1") is None
    assert await facade.access_token_for("u2") == "t-2"

    await facade.clear_auth_payload()
    assert await facade.access_token_for("u2") is None
    assert await facade.authenticated_user_id() is None


@pytest.mark.asyncio
async def test_bearer_rides_a_real_client_and_retries_a_401_with_the_new_token() -> None:
    """End to end through an httpx2 client, as FastMCP's per-session client
    uses it: the first request carries the stored token; the 401 makes it
    re-read the session and resend once with the rotated one."""
    seen: list[str | None] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request.headers.get("Authorization"))
        return httpx2.Response(401 if len(seen) == 1 else 200)

    bearer = CairnlyBearerAuth(user_id="u1", fetch_token=_fetcher(["stale", "fresh"]))
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler), auth=bearer) as client:
        response = await client.post("https://gw.example/mcp", json={})

    assert response.status_code == 200
    assert seen == ["Bearer stale", "Bearer fresh"]
