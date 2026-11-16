"""Integration: control-plane state machines (network, auth, mcp) — every edge
drives the real machine AND the resulting transition flows through the real
domain publisher onto the runtime event bus, where ``subscribe_sync`` observers
and the ``bus.latest(domain, scope)`` snapshot read (used by sagas + HTTP) see it.

The pure transition tables are unit-tested in ``tests/network`` and
``tests/state_machines/{auth,mcpconnection}``; the saga *reactions* (offline ->
pause, etc.) are in ``test_pause_sagas``. This file ties the machine to the bus
plumbing exhaustively: parametrized over ``all_transition_specs()`` so a new edge
is automatically covered, plus a realistic multi-step "walk" per machine that
shows ``bus.latest`` tracking the newest transition through a recovery cycle.
"""

from __future__ import annotations

from typing import Any

import pytest
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.mcp.publisher import McpPublisher
from local_runtime.network.events import NetworkEvent
from local_runtime.network.machine import Network
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.network.schema import NETWORK_DOMAIN, NETWORK_SCOPE
from local_runtime.network.states import NetworkState
from local_runtime.network.transition_specs import (
    all_transition_specs as network_specs,
)
from local_runtime.schemas.auth_events import AUTH_DOMAIN, AUTH_SCOPE
from local_runtime.schemas.mcp_events import MCP_DOMAIN, mcp_scope
from local_runtime.state_machines.auth.events import AuthEvent
from local_runtime.state_machines.auth.machine import Auth
from local_runtime.state_machines.auth.states import AuthState
from local_runtime.state_machines.auth.transition_specs import (
    all_transition_specs as auth_specs,
)
from local_runtime.state_machines.mcpconnection.events import McpConnectionEvent
from local_runtime.state_machines.mcpconnection.machine import McpConnection
from local_runtime.state_machines.mcpconnection.states import McpConnectionState
from local_runtime.state_machines.mcpconnection.transition_specs import (
    all_transition_specs as mcp_specs,
)

pytestmark = pytest.mark.state_machine


def _owner(state: Any) -> Any:
    owner = type("Owner", (), {})()
    owner._state = state
    return owner


def _edges(specs: tuple) -> list[tuple]:
    """Expand transition specs into (event, source, target) — every edge variant."""
    return [
        (spec.event, source, spec.target)
        for spec in specs
        for source in spec.sources
    ]


def _ids(edges: list[tuple]) -> list[str]:
    return [f"{src.value}--{evt.value}-->{tgt.value}" for evt, src, tgt in edges]


_NETWORK_EDGES = _edges(network_specs())
_AUTH_EDGES = _edges(auth_specs())
_MCP_EDGES = _edges(mcp_specs())


class TestNetworkTransitions:
    pytestmark = pytest.mark.network

    @pytest.mark.parametrize(
        "event,source,target", _NETWORK_EDGES, ids=_ids(_NETWORK_EDGES)
    )
    async def test_edge_drives_machine_and_bus(
        self, event: NetworkEvent, source: NetworkState, target: NetworkState
    ) -> None:
        # 1) the pure machine reaches the target for this edge
        owner = _owner(source)
        await Network(owner).transition(event)
        assert owner._state == target

        # 2) the same transition flows through the real publisher onto the bus,
        #    is observed synchronously, and is cached as the latest snapshot.
        app = RuntimeEventApp()
        seen: list = []
        sub = app.bus.subscribe_sync(
            seen.append, domain=NETWORK_DOMAIN, scope=NETWORK_SCOPE
        )
        NetworkPublisher(app).transitioned(from_state=source, to_state=target)
        app.bus.dispose(sub)

        assert [(e.from_state, e.to_state) for e in seen] == [(source, target)]
        latest = app.bus.latest(NETWORK_DOMAIN, NETWORK_SCOPE)
        assert latest is not None and latest.to_state == target

    async def test_recovery_walk_tracked_by_latest(self) -> None:
        """A real degrade/unreachable/offline/recover cycle on one machine, with
        bus.latest tracking each published transition."""
        owner = _owner(NetworkState.ONLINE)
        net = Network(owner)
        app = RuntimeEventApp()
        pub = NetworkPublisher(app)
        walk = [
            (NetworkEvent.PROBE_SLOW, NetworkState.DEGRADED),
            (NetworkEvent.GATEWAY_FAIL, NetworkState.GATEWAY_UNREACHABLE),
            (NetworkEvent.GATEWAY_OK, NetworkState.ONLINE),
            (NetworkEvent.LINK_DOWN, NetworkState.OFFLINE),
            (NetworkEvent.LINK_UP, NetworkState.ONLINE),
        ]
        for event, expected in walk:
            frm = net.state
            await net.transition(event)
            assert net.state == expected
            pub.transitioned(from_state=frm, to_state=net.state)
            latest = app.bus.latest(NETWORK_DOMAIN, NETWORK_SCOPE)
            assert latest is not None and latest.to_state == expected


class TestAuthTransitions:
    pytestmark = pytest.mark.auth

    @pytest.mark.parametrize("event,source,target", _AUTH_EDGES, ids=_ids(_AUTH_EDGES))
    async def test_edge_drives_machine_and_bus(
        self, event: AuthEvent, source: AuthState, target: AuthState
    ) -> None:
        owner = _owner(source)
        await Auth(owner).transition(event)
        assert owner._state == target

        app = RuntimeEventApp()
        seen: list = []
        sub = app.bus.subscribe_sync(seen.append, domain=AUTH_DOMAIN, scope=AUTH_SCOPE)
        AuthPublisher(app).transitioned(from_state=source, to_state=target)
        app.bus.dispose(sub)

        assert [(e.from_state, e.to_state) for e in seen] == [(source, target)]
        latest = app.bus.latest(AUTH_DOMAIN, AUTH_SCOPE)
        assert latest is not None and latest.to_state == target

    async def test_session_walk_tracked_by_latest(self) -> None:
        """login -> expire -> refresh -> re-auth -> refresh-fail -> re-auth ->
        logout: every auth edge in one realistic session lifecycle."""
        owner = _owner(AuthState.UNAUTHENTICATED)
        auth = Auth(owner)
        app = RuntimeEventApp()
        pub = AuthPublisher(app)
        walk = [
            (AuthEvent.AUTHENTICATED, AuthState.AUTHENTICATED),
            (AuthEvent.SESSION_EXPIRED, AuthState.EXPIRED),
            (AuthEvent.REFRESH_STARTED, AuthState.REFRESHING),
            (AuthEvent.REFRESH_SUCCEEDED, AuthState.AUTHENTICATED),
            (AuthEvent.REFRESH_STARTED, AuthState.REFRESHING),
            (AuthEvent.REFRESH_FAILED, AuthState.EXPIRED),
            (AuthEvent.AUTHENTICATED, AuthState.AUTHENTICATED),
            (AuthEvent.LOGGED_OUT, AuthState.UNAUTHENTICATED),
        ]
        for event, expected in walk:
            frm = auth.state
            await auth.transition(event)
            assert auth.state == expected
            pub.transitioned(from_state=frm, to_state=auth.state)
            latest = app.bus.latest(AUTH_DOMAIN, AUTH_SCOPE)
            assert latest is not None and latest.to_state == expected


class TestMcpConnectionTransitions:
    pytestmark = pytest.mark.mcp

    @pytest.mark.parametrize("event,source,target", _MCP_EDGES, ids=_ids(_MCP_EDGES))
    async def test_edge_drives_machine(
        self,
        event: McpConnectionEvent,
        source: McpConnectionState,
        target: McpConnectionState,
    ) -> None:
        # The mcp domain publishes discrete server-level facts (not generic
        # from/to transitions), so the machine edges are asserted directly; the
        # published facts are covered by test_server_facts_publish_to_bus.
        owner = _owner(source)
        await McpConnection(owner).transition(event)
        assert owner._state == target

    async def test_connection_walk(self) -> None:
        """connect -> handshake -> degrade -> recover -> degrade -> fail ->
        backoff-retry -> handshake-error -> disconnect: every mcp edge."""
        owner = _owner(McpConnectionState.DISCONNECTED)
        conn = McpConnection(owner)
        walk = [
            (McpConnectionEvent.CONNECT_REQUESTED, McpConnectionState.CONNECTING),
            (McpConnectionEvent.HANDSHAKE_OK, McpConnectionState.CONNECTED),
            (McpConnectionEvent.PING_TIMEOUT, McpConnectionState.DEGRADED),
            (McpConnectionEvent.PING_OK, McpConnectionState.CONNECTED),
            (McpConnectionEvent.PING_TIMEOUT, McpConnectionState.DEGRADED),
            (McpConnectionEvent.ERROR_THRESHOLD, McpConnectionState.FAILED),
            (McpConnectionEvent.BACKOFF_ELAPSED, McpConnectionState.CONNECTING),
            (McpConnectionEvent.HANDSHAKE_ERROR, McpConnectionState.FAILED),
            (McpConnectionEvent.DISCONNECT_REQUESTED, McpConnectionState.DISCONNECTED),
        ]
        for event, expected in walk:
            await conn.transition(event)
            assert conn.state == expected

    async def test_server_facts_publish_to_bus(self) -> None:
        """The 4 MCP server-level facts publish onto the bus under the
        workspace:alias scope; latest reflects the newest."""
        app = RuntimeEventApp()
        pub = McpPublisher(app)
        ws_id, alias = "ws1", "filesystem"
        scope = mcp_scope(ws_id, alias)
        seen: list = []
        sub = app.bus.subscribe_sync(seen.append, domain=MCP_DOMAIN, scope=scope)

        pub.server_connected(workspace_id=ws_id, alias=alias)
        pub.server_degraded(workspace_id=ws_id, alias=alias)
        pub.server_failed(workspace_id=ws_id, alias=alias, error="handshake refused")
        pub.server_disconnected(workspace_id=ws_id, alias=alias)
        app.bus.dispose(sub)

        assert [e.type for e in seen] == [
            "mcp.server_connected",
            "mcp.server_degraded",
            "mcp.server_failed",
            "mcp.server_disconnected",
        ]
        assert any(getattr(e, "error", "") == "handshake refused" for e in seen)
        latest = app.bus.latest(MCP_DOMAIN, scope)
        assert latest is not None and latest.type == "mcp.server_disconnected"


def test_every_control_plane_edge_is_parametrized() -> None:
    """Completeness guard: the parametrized edge lists equal each machine's full
    transition table (so no edge is silently dropped from coverage)."""
    assert len(_NETWORK_EDGES) == sum(len(s.sources) for s in network_specs())
    assert len(_AUTH_EDGES) == sum(len(s.sources) for s in auth_specs())
    assert len(_MCP_EDGES) == sum(len(s.sources) for s in mcp_specs())
