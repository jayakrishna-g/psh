"""1B.2 — Network state machine: pure edges, hard signals immediate."""

from __future__ import annotations

import pytest
from local_runtime.network.events import NetworkEvent
from local_runtime.network.machine import Network
from local_runtime.network.states import NetworkState
from local_runtime.network.transition_specs import all_transition_specs


def _owner(state: NetworkState):
    owner = type("Owner", (), {})()
    owner._state = state
    return owner


@pytest.mark.asyncio
async def test_all_declared_edges_are_valid() -> None:
    for spec in all_transition_specs():
        for source in spec.sources:
            owner = _owner(source)
            await Network(owner).transition(spec.event)
            assert owner._state == spec.target


@pytest.mark.asyncio
async def test_link_down_offline_immediately_from_any_up_state() -> None:
    for state in (
        NetworkState.ONLINE,
        NetworkState.DEGRADED,
        NetworkState.GATEWAY_UNREACHABLE,
    ):
        owner = _owner(state)
        await Network(owner).transition(NetworkEvent.LINK_DOWN)
        assert owner._state == NetworkState.OFFLINE


@pytest.mark.asyncio
async def test_offline_recovers_on_link_up() -> None:
    owner = _owner(NetworkState.OFFLINE)
    await Network(owner).transition(NetworkEvent.LINK_UP)
    assert owner._state == NetworkState.ONLINE


@pytest.mark.asyncio
async def test_try_transition_noops_on_invalid_edge() -> None:
    owner = _owner(NetworkState.ONLINE)
    net = Network(owner)
    # link_up is invalid from ONLINE -> no-op, no raise.
    assert await net.try_transition(NetworkEvent.LINK_UP) is False
    assert owner._state == NetworkState.ONLINE
    assert await net.try_transition(NetworkEvent.PROBE_SLOW) is True
    assert owner._state == NetworkState.DEGRADED


@pytest.mark.asyncio
async def test_gateway_fail_from_online_and_degraded() -> None:
    for state in (NetworkState.ONLINE, NetworkState.DEGRADED):
        owner = _owner(state)
        await Network(owner).transition(NetworkEvent.GATEWAY_FAIL)
        assert owner._state == NetworkState.GATEWAY_UNREACHABLE
