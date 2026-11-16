"""1B.1 — McpConnection state machine: all edges valid, forks deterministic."""

from __future__ import annotations

import pytest
from local_runtime.state_machines.mcpconnection.events import McpConnectionEvent
from local_runtime.state_machines.mcpconnection.machine import McpConnection
from local_runtime.state_machines.mcpconnection.states import McpConnectionState
from local_runtime.state_machines.mcpconnection.transition_specs import (
    all_transition_specs,
)


def _owner(state: McpConnectionState):
    owner = type("Owner", (), {})()
    owner._state = state
    return owner


@pytest.mark.asyncio
async def test_all_declared_edges_are_valid() -> None:
    for spec in all_transition_specs():
        for source in spec.sources:
            owner = _owner(source)
            conn = McpConnection(owner)
            await conn.transition(spec.event)
            assert owner._state == spec.target


@pytest.mark.asyncio
async def test_invalid_edge_raises() -> None:
    owner = _owner(McpConnectionState.DISCONNECTED)
    conn = McpConnection(owner)
    with pytest.raises(RuntimeError, match="Invalid McpConnection event"):
        await conn.transition(McpConnectionEvent.HANDSHAKE_OK)


@pytest.mark.asyncio
async def test_failed_to_connecting_requires_backoff_elapsed() -> None:
    owner = _owner(McpConnectionState.FAILED)
    conn = McpConnection(owner)
    # Only backoff_elapsed (or an explicit connect_requested) leaves FAILED toward
    # CONNECTING; a stray ping does not.
    with pytest.raises(RuntimeError):
        await conn.transition(McpConnectionEvent.PING_OK)
    await conn.transition(McpConnectionEvent.BACKOFF_ELAPSED)
    assert owner._state == McpConnectionState.CONNECTING


@pytest.mark.asyncio
async def test_degraded_fork_resolves_deterministically() -> None:
    # DEGRADED -> CONNECTED on ping_ok; DEGRADED -> FAILED on error_threshold.
    recovered = _owner(McpConnectionState.DEGRADED)
    await McpConnection(recovered).transition(McpConnectionEvent.PING_OK)
    assert recovered._state == McpConnectionState.CONNECTED

    failed = _owner(McpConnectionState.DEGRADED)
    await McpConnection(failed).transition(McpConnectionEvent.ERROR_THRESHOLD)
    assert failed._state == McpConnectionState.FAILED


@pytest.mark.asyncio
async def test_disconnect_from_any_active_state() -> None:
    for state in (
        McpConnectionState.CONNECTING,
        McpConnectionState.CONNECTED,
        McpConnectionState.DEGRADED,
        McpConnectionState.FAILED,
    ):
        owner = _owner(state)
        await McpConnection(owner).transition(McpConnectionEvent.DISCONNECT_REQUESTED)
        assert owner._state == McpConnectionState.DISCONNECTED


@pytest.mark.asyncio
async def test_transition_if_guards_source() -> None:
    owner = _owner(McpConnectionState.CONNECTED)
    conn = McpConnection(owner)
    moved = await conn.transition_if(
        McpConnectionEvent.PING_TIMEOUT,
        allowed_sources=(McpConnectionState.CONNECTED,),
    )
    assert moved is True and owner._state == McpConnectionState.DEGRADED
    not_moved = await conn.transition_if(
        McpConnectionEvent.PING_TIMEOUT,
        allowed_sources=(McpConnectionState.CONNECTED,),
    )
    assert not_moved is False  # now DEGRADED, source disallowed -> no-op
