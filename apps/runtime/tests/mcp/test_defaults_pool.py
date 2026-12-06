"""DefaultsPoolManager: per-user pooled runtime-default MCP connections.

The load-bearing behaviors: one shared entry per (server, user) across chat
builds; fingerprint-driven reconnect when auth headers rotate (tokens are
baked into the transport at construction); failures omit the toolset instead
of failing the chat build; sign-out eviction.
"""

from __future__ import annotations

import asyncio
import base64
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.mcp.defaults import RuntimeDefaultMCPServer
from local_runtime.mcp.defaults_pool import DefaultsPoolManager


class FakeTransport:
    """Refcounted async-context double mirroring pydantic-ai's MCPServer."""

    def __init__(self, headers: dict[str, str] | None) -> None:
        self.headers = headers
        self.enters = 0
        self.exits = 0
        self.transport_inits = 0
        self.running_count = 0
        self.fail_enters = 0
        self.client = SimpleNamespace(ping=self._ping)

    async def _ping(self) -> bool:
        return True

    async def __aenter__(self) -> FakeTransport:
        self.enters += 1
        if self.fail_enters > 0:
            self.fail_enters -= 1
            raise RuntimeError("enter boom")
        if self.running_count == 0:
            self.transport_inits += 1
        self.running_count += 1
        return self

    async def __aexit__(self, *args: object) -> None:
        self.exits += 1
        self.running_count -= 1

    @property
    def is_running(self) -> bool:
        return self.running_count > 0


def _server(**overrides: Any) -> RuntimeDefaultMCPServer:
    defaults: dict[str, Any] = dict(  # noqa: C408
        server_id="identity_mcp",
        display_name="Identity",
        description="d",
        url="https://mcp.example/mcp",
        tool_prefix="identity__",
        requires_authenticated_user=True,
        send_authenticated_user_headers=True,
        instructions="Use the tools.",
    )
    defaults.update(overrides)
    return RuntimeDefaultMCPServer(**defaults)


def _manager(
    server: RuntimeDefaultMCPServer, *, monkeypatch: pytest.MonkeyPatch
) -> tuple[DefaultsPoolManager, list[FakeTransport]]:
    built: list[FakeTransport] = []

    def fake_build_server(self: RuntimeDefaultMCPServer, *, headers: Any) -> Any:
        transport = FakeTransport(headers)
        built.append(transport)
        return transport

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", fake_build_server)
    return DefaultsPoolManager(servers=(server,)), built


def _user(uid: str = "user-1", name: str | None = "Person One") -> dict[str, Any]:
    user: dict[str, Any] = {"id": uid}
    if name is not None:
        user["name"] = name
    return user


@pytest.mark.asyncio
async def test_same_user_shares_one_connection(monkeypatch: pytest.MonkeyPatch) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    first = await manager.acquire(authenticated_cairnly_user=_user())
    second = await manager.acquire(authenticated_cairnly_user=_user())

    assert len(built) == 1
    assert built[0].transport_inits == 1  # ONE transport across both builds
    assert first[0].toolset is second[0].toolset is built[0]
    assert first[0].server_id == "identity_mcp"
    assert first[0].instructions == "Use the tools."
    await manager.close()
    assert built[0].running_count == 0


@pytest.mark.asyncio
async def test_distinct_users_get_distinct_connections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    a = await manager.acquire(authenticated_cairnly_user=_user("user-a", "Person A"))
    b = await manager.acquire(authenticated_cairnly_user=_user("user-b", "Person B"))

    assert len(built) == 2
    assert a[0].toolset is not b[0].toolset
    await manager.close()


@pytest.mark.asyncio
async def test_header_rotation_installs_fresh_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Headers are baked at construction — changed identity headers must
    produce a NEW instance, while the old one is only released from the pool
    (an in-flight run would keep it alive via the refcount)."""
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    old = (await manager.acquire(authenticated_cairnly_user=_user(name="Old Name")))[0].toolset
    rotated = (await manager.acquire(authenticated_cairnly_user=_user(name="New Name")))[
        0
    ].toolset

    assert rotated is not old
    assert len(built) == 2
    assert old.running_count == 0  # pool hold released
    assert rotated.running_count == 1
    assert base64.b64decode(rotated.headers["X-User-Name-Base64"]).decode() == "New Name"

    # Same token again → reuse, no third transport.
    again = (await manager.acquire(authenticated_cairnly_user=_user(name="New Name")))[
        0
    ].toolset
    assert again is rotated and len(built) == 2
    await manager.close()


@pytest.mark.asyncio
async def test_disabled_server_is_not_connected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    acquired = await manager.acquire(
        authenticated_cairnly_user=_user(), disabled_server_ids={"identity_mcp"}
    )

    assert acquired == []
    assert built == []
    await manager.close()


@pytest.mark.asyncio
async def test_opt_in_mr_hub_requires_enabled_server_ids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """MR Hub ships ``enabled_by_default=False`` — pool must honor opt-in."""
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    server = _server(
        server_id=MR_HUB_SERVER_ID,
        display_name="MR Hub",
        url="http://127.0.0.1:8003/mcp",
        tool_prefix="mr_hub_",
        requires_authenticated_user=True,
        send_authenticated_user_headers=False,
        enabled_by_default=False,
    )
    built_toolsets: list[Any] = []

    def fake_build_toolset(
        self: RuntimeDefaultMCPServer,
        *,
        authenticated_cairnly_user: Any,
        disabled_server_ids: Any = None,
        enabled_server_ids: Any = None,
        cairnly_bearer_auth: Any = None,
    ) -> Any:
        transport = FakeTransport({"Authorization": "Bearer x"})
        built_toolsets.append(transport)
        return transport

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_toolset", fake_build_toolset)
    manager = DefaultsPoolManager(servers=(server,))

    assert await manager.acquire(authenticated_cairnly_user=_user()) == []
    assert built_toolsets == []

    acquired = await manager.acquire(
        authenticated_cairnly_user=_user(),
        enabled_server_ids={MR_HUB_SERVER_ID},
    )
    assert len(acquired) == 1
    assert acquired[0].server_id == MR_HUB_SERVER_ID
    assert acquired[0].toolset is built_toolsets[0]
    await manager.close()


@pytest.mark.asyncio
async def test_mr_hub_bearer_rotation_keeps_the_pooled_transport_when_dynamic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With a Cairnly token fetcher the bearer is resolved per request, so a token
    rotation between agent builds must reuse the pooled MR Hub transport (and
    hand it a CairnlyBearerAuth for the right user) instead of reconnecting."""
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID, CairnlyBearerAuth

    server = _server(
        server_id=MR_HUB_SERVER_ID,
        display_name="MR Hub",
        url="http://127.0.0.1:8003/mcp",
        tool_prefix="mr_hub__",
        send_authenticated_user_headers=False,
        enabled_by_default=False,
    )
    built: list[tuple[FakeTransport, Any]] = []

    def fake_build_toolset(self: RuntimeDefaultMCPServer, *, cairnly_bearer_auth: Any = None, **_: Any) -> Any:
        transport = FakeTransport(None)
        transport.http_client = SimpleNamespace(aclose=_async_noop)
        built.append((transport, cairnly_bearer_auth))
        return transport

    async def fetch(user_id: str | None, *, force: bool = False) -> str | None:
        return "current"

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_toolset", fake_build_toolset)
    manager = DefaultsPoolManager(servers=(server,))
    user = _user()

    first = await manager.acquire(
        authenticated_cairnly_user={**user, "_cairnly_access_token": "tok-1"},
        enabled_server_ids={MR_HUB_SERVER_ID},
        cairnly_token_fetcher=fetch,
    )
    second = await manager.acquire(
        authenticated_cairnly_user={**user, "_cairnly_access_token": "tok-2"},
        enabled_server_ids={MR_HUB_SERVER_ID},
        cairnly_token_fetcher=fetch,
    )

    assert len(built) == 1
    assert first[0].toolset is second[0].toolset
    auth = built[0][1]
    assert isinstance(auth, CairnlyBearerAuth)
    assert auth._user_id == user["id"]
    await manager.close()


async def _async_noop() -> None:
    return None


@pytest.mark.asyncio
async def test_mr_hub_gateway_that_cannot_connect_is_omitted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With the build-time probe gone, the pool's connect is what keeps a dead
    gateway route away from the agent: MR Hub is omitted, then retried."""
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID, RUNTIME_DEFAULT_MCP_SERVERS

    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "https://cairnly-gateway-dev.example.com")
    mr_hub = next(s for s in RUNTIME_DEFAULT_MCP_SERVERS if s.server_id == MR_HUB_SERVER_ID)
    built: list[FakeTransport] = []

    def fake_build_server(self: RuntimeDefaultMCPServer, **kwargs: Any) -> Any:
        transport = FakeTransport(kwargs.get("headers"))
        transport.fail_enters = 1 if not built else 0
        built.append(transport)
        return transport

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", fake_build_server)
    manager = DefaultsPoolManager(servers=(mr_hub,))
    user = {"id": "user-1", "_cairnly_access_token": "session-token"}

    assert await manager.acquire(
        authenticated_cairnly_user=user, enabled_server_ids={MR_HUB_SERVER_ID}
    ) == []

    retried = await manager.acquire(
        authenticated_cairnly_user=user, enabled_server_ids={MR_HUB_SERVER_ID}
    )
    assert [a.toolset for a in retried] == [built[1]]
    assert built[1].headers["Authorization"] == "Bearer session-token"
    await manager.close()


@pytest.mark.asyncio
async def test_unauthenticated_user_skips_auth_requiring_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    acquired = await manager.acquire(authenticated_cairnly_user=None)

    assert acquired == []  # requires_authenticated_user gate preserved
    assert built == []
    await manager.close()


@pytest.mark.asyncio
async def test_connect_failure_is_omitted_then_retried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed default connect must never fail the chat build — the toolset
    (and with it the instructions) is omitted, and the next build retries."""
    server = _server()
    built: list[FakeTransport] = []

    fail_first = {"pending": True}

    def fake_build_server(self: RuntimeDefaultMCPServer, *, headers: Any) -> Any:
        transport = FakeTransport(headers)
        if fail_first["pending"]:
            fail_first["pending"] = False
            transport.fail_enters = 1
        built.append(transport)
        return transport

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", fake_build_server)
    manager = DefaultsPoolManager(servers=(server,))

    assert await manager.acquire(authenticated_cairnly_user=_user()) == []

    retried = await manager.acquire(authenticated_cairnly_user=_user())
    assert len(retried) == 1 and retried[0].toolset is built[1]
    await manager.close()


@pytest.mark.asyncio
async def test_evict_all_drops_entries_but_not_inflight_holders(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)
    toolset = (await manager.acquire(authenticated_cairnly_user=_user()))[0].toolset

    async with toolset:  # an in-flight agent run holds the transport
        await manager.evict_all()
        assert toolset.is_running  # the run's hold survives sign-out
    assert toolset.running_count == 0

    # Post-eviction acquire builds a fresh connection.
    fresh = (await manager.acquire(authenticated_cairnly_user=_user()))[0].toolset
    assert fresh is not toolset
    await manager.close()


@pytest.mark.asyncio
async def test_concurrent_acquires_share_one_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    results = await asyncio.gather(
        *(manager.acquire(authenticated_cairnly_user=_user()) for _ in range(5))
    )

    toolsets = {r[0].toolset for r in results}
    assert len(toolsets) == 1
    assert len(built) == 1
    await manager.close()


@pytest.mark.asyncio
async def test_evict_during_inflight_acquire_leaves_nothing_pooled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sign-out landing inside a build's connect window: the eviction bumps
    the generation, so the acquire tears down the transport it just connected
    instead of pooling a credential that outlived the session."""
    server = _server()
    built: list[FakeTransport] = []
    gate = asyncio.Event()

    class GatedTransport(FakeTransport):
        async def __aenter__(self) -> GatedTransport:
            await gate.wait()
            return await super().__aenter__()

    def fake_build_server(self: RuntimeDefaultMCPServer, *, headers: Any) -> Any:
        transport = GatedTransport(headers)
        built.append(transport)
        return transport

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", fake_build_server)
    manager = DefaultsPoolManager(servers=(server,))

    acquire_task = asyncio.create_task(
        manager.acquire(authenticated_cairnly_user=_user())
    )
    for _ in range(8):
        await asyncio.sleep(0)  # acquire is parked inside the gated connect

    evict_task = asyncio.create_task(manager.evict_all())
    for _ in range(8):
        await asyncio.sleep(0)
    gate.set()

    acquired = await asyncio.wait_for(acquire_task, timeout=5.0)
    await asyncio.wait_for(evict_task, timeout=5.0)

    assert acquired == []  # the poisoned acquisition was omitted, not pooled
    assert manager._pool.connected_aliases() == set()
    assert all(t.running_count == 0 for t in built)  # nothing left entered
    assert manager._fingerprints == {}
    await manager.close()


@pytest.mark.asyncio
async def test_acquire_after_evict_generation_is_aborted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An acquire that captured its generation before sign-out must not
    reconnect with the stale user afterwards."""
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    generation_before = manager._generation
    await manager.evict_all()
    assert manager._generation == generation_before + 1

    # Simulate a build that snapshotted the pre-eviction generation.
    with pytest.raises(RuntimeError):
        await manager._acquire_one(
            manager._servers[0],
            authenticated_cairnly_user=_user(),
            user_id="user-1",
            generation=generation_before,
        )
    assert built == []  # never even constructed a transport
    await manager.close()


@pytest.mark.asyncio
async def test_close_refuses_new_acquisitions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)
    await manager.close()

    assert await manager.acquire(authenticated_cairnly_user=_user()) == []
    assert built == []


# ── Egress reset hook (2026-09-07 CorpLink follow-up) ───────────────────────
#
# Pooled transports outlive network transitions. When the connectivity loop
# decides this process's egress went stale, the pool must drop its entries the
# same way evict_all() does — retire-not-close, fingerprints gone so the next
# acquire rebuilds — but WITHOUT the generation bump, because a network
# recovery has none of the security reasons a sign-out has to abort in-flight
# acquisitions.


@pytest.mark.asyncio
async def test_manager_registers_an_egress_reset_hook(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.network.egress import (
        clear_egress_resets,
        registered_egress_resets,
    )

    clear_egress_resets()
    manager, _built = _manager(_server(), monkeypatch=monkeypatch)
    try:
        assert "mcp_defaults_pool" in registered_egress_resets()
    finally:
        await manager.close()
    assert "mcp_defaults_pool" not in registered_egress_resets()


@pytest.mark.asyncio
async def test_egress_reset_drops_pooled_entries_without_bumping_generation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, built = _manager(_server(), monkeypatch=monkeypatch)

    entry = (await manager.acquire(authenticated_cairnly_user=_user()))[0].toolset
    generation_before = manager._generation
    fingerprint_before = dict(manager._fingerprints)

    await manager.reset_connections()

    assert manager._generation == generation_before  # no abort semantics
    assert manager._fingerprints == {}  # next acquire must rebuild
    assert entry.running_count == 0  # pool hold released

    # And the next acquire builds a FRESH transport rather than reusing.
    rebuilt = (await manager.acquire(authenticated_cairnly_user=_user()))[0].toolset
    assert rebuilt is not entry
    assert len(built) == 2
    assert fingerprint_before is not manager._fingerprints
    await manager.close()


@pytest.mark.asyncio
async def test_egress_reset_after_close_is_a_no_op(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, _built = _manager(_server(), monkeypatch=monkeypatch)
    await manager.close()

    # Must not raise even though the pool is gone.
    await manager.reset_connections()


# ── fingerprints(): what an agent compares against what the pool would build ──


class _PatStore:
    """Stand-in for the on-device GitLab / Harness token stores."""

    def __init__(self, token: str | None) -> None:
        self.token = token

    def get_token(self) -> str | None:
        return self.token


def _mr_hub_pool(monkeypatch: pytest.MonkeyPatch) -> tuple[DefaultsPoolManager, _PatStore, _PatStore]:
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    server = _server(
        server_id=MR_HUB_SERVER_ID,
        display_name="MR Hub",
        url="http://127.0.0.1:8003/mcp",
        tool_prefix="mr_hub__",
        enabled_by_default=False,
        send_authenticated_user_headers=True,
    )
    gitlab, harness = _PatStore("test-pat-1"), _PatStore(None)
    monkeypatch.setattr("local_runtime.mr_hub.gitlab_pat_store.get_gitlab_pat_store", lambda: gitlab)
    monkeypatch.setattr("local_runtime.mr_hub.harness_pat_store.get_harness_pat_store", lambda: harness)

    def fake_build_toolset(self: RuntimeDefaultMCPServer, **_: Any) -> Any:
        return FakeTransport(None)

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_toolset", fake_build_toolset)
    return DefaultsPoolManager(servers=(server,)), gitlab, harness


async def _fetch_token(user_id: str | None, *, force: bool = False) -> str | None:
    return "tok"


@pytest.mark.asyncio
async def test_fingerprints_equal_what_acquire_stores(monkeypatch: pytest.MonkeyPatch) -> None:
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    manager, _, _ = _mr_hub_pool(monkeypatch)
    kwargs = {
        "authenticated_cairnly_user": _user(),
        "enabled_server_ids": {MR_HUB_SERVER_ID},
        "cairnly_token_fetcher": _fetch_token,
    }

    await manager.acquire(**kwargs)

    stored = {sid: manager._fingerprints[manager._alias(sid, "user-1")] for sid in (MR_HUB_SERVER_ID,)}
    assert manager.fingerprints(**kwargs) == stored
    await manager.close()


@pytest.mark.asyncio
async def test_a_rotated_pat_moves_the_fingerprint_exactly_when_the_pool_swaps_the_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    manager, gitlab, harness = _mr_hub_pool(monkeypatch)
    kwargs = {
        "authenticated_cairnly_user": _user(),
        "enabled_server_ids": {MR_HUB_SERVER_ID},
        "cairnly_token_fetcher": _fetch_token,
    }
    first = (await manager.acquire(**kwargs))[0].toolset
    held_by_agent = manager.fingerprints(**kwargs)

    # Nothing changed: same fingerprint, the pool hands back the same transport.
    assert manager.fingerprints(**kwargs) == held_by_agent
    assert (await manager.acquire(**kwargs))[0].toolset is first

    for rotate in (
        lambda: setattr(gitlab, "token", "test-pat-2"),
        lambda: setattr(harness, "token", "harness-pat"),
    ):
        rotate()
        assert manager.fingerprints(**kwargs) != held_by_agent
        replaced = (await manager.acquire(**kwargs))[0].toolset
        assert replaced is not first, "the pool swapped the transport the agent still holds"
        first, held_by_agent = replaced, manager.fingerprints(**kwargs)
    await manager.close()


@pytest.mark.asyncio
async def test_a_cairnly_token_refresh_is_not_a_change_when_the_bearer_is_per_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    manager, _, _ = _mr_hub_pool(monkeypatch)
    common = {"enabled_server_ids": {MR_HUB_SERVER_ID}}

    def fingerprints(token: str, fetcher: Any) -> dict[str, str]:
        user = {**_user(), "_cairnly_access_token": token}
        return manager.fingerprints(
            authenticated_cairnly_user=user, cairnly_token_fetcher=fetcher, **common
        )

    assert fingerprints("tok-1", _fetch_token) == fingerprints("tok-2", _fetch_token)
    # Without a fetcher the token is baked into the transport, so a new one is a change.
    assert fingerprints("tok-1", None) != fingerprints("tok-2", None)
    await manager.close()


@pytest.mark.asyncio
async def test_only_servers_enabled_for_this_chat_are_fingerprinted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.mcp.defaults import MR_HUB_SERVER_ID

    manager, _, _ = _mr_hub_pool(monkeypatch)
    user = _user()

    assert manager.fingerprints(authenticated_cairnly_user=user) == {}  # opt-in server, not enabled
    assert set(
        manager.fingerprints(authenticated_cairnly_user=user, enabled_server_ids={MR_HUB_SERVER_ID})
    ) == {MR_HUB_SERVER_ID}
    assert (
        manager.fingerprints(
            authenticated_cairnly_user=user,
            enabled_server_ids={MR_HUB_SERVER_ID},
            disabled_server_ids={MR_HUB_SERVER_ID},
        )
        == {}
    )
    await manager.close()
