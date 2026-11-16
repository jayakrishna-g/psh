"""1B.2 driver — NetworkProbe feeds debounced events into the Network machine."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.network.connectivity import ConnectivityFacts
from local_runtime.network.events_router import network_events
from local_runtime.network.probe import NetworkProbe
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.network.schema import NetworkTransitioned
from local_runtime.network.states import NetworkState


def _probe(app: RuntimeEventApp, results: list[bool], **kw) -> NetworkProbe:
    seq = iter(results)

    async def probe_fn() -> bool:
        try:
            return next(seq)
        except StopIteration:
            return True

    return NetworkProbe(
        publisher=NetworkPublisher(app),
        probe_fn=probe_fn,
        threshold=kw.get("threshold", 3),
        initial_state=kw.get("initial_state", NetworkState.ONLINE),
    )


def _collect(app: RuntimeEventApp) -> list[NetworkTransitioned]:
    seen: list[NetworkTransitioned] = []
    app.bus.subscribe_sync(seen.append, domain="network")
    return seen


@pytest.mark.asyncio
async def test_single_failure_does_not_transition() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(app, [False])
    await probe.tick()
    assert probe.state is NetworkState.ONLINE
    assert seen == []


@pytest.mark.asyncio
async def test_threshold_consecutive_failures_go_unreachable_and_publish() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(app, [False, False, False], threshold=3)
    await probe.tick()
    await probe.tick()
    await probe.tick()
    assert probe.state is NetworkState.GATEWAY_UNREACHABLE
    assert len(seen) == 1
    assert seen[0].to_state is NetworkState.GATEWAY_UNREACHABLE


@pytest.mark.asyncio
async def test_flap_does_not_transition() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(app, [False, True, False, True, False, True], threshold=3)
    for _ in range(6):
        await probe.tick()
    assert probe.state is NetworkState.ONLINE
    assert seen == []


@pytest.mark.asyncio
async def test_recovery_after_first_success() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(
        app,
        [True],
        threshold=3,
        initial_state=NetworkState.GATEWAY_UNREACHABLE,
    )
    await probe.tick()
    assert probe.state is NetworkState.ONLINE
    assert seen[-1].to_state is NetworkState.ONLINE


@pytest.mark.asyncio
async def test_observations_drive_disconnect_hysteresis_and_recovery() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(app, [], threshold=3)

    await probe.observe(False)
    await probe.observe(False)
    assert probe.gateway_reachable is True
    assert seen == []

    await probe.observe(False)
    assert probe.gateway_reachable is False
    assert seen[-1].to_state is NetworkState.GATEWAY_UNREACHABLE

    await probe.observe(True)
    assert probe.gateway_reachable is True
    assert seen[-1].to_state is NetworkState.ONLINE


@pytest.mark.asyncio
async def test_observations_wake_recovery_without_holding_or_resuming_turns() -> None:
    manager = MagicMock()
    manager.hold_new_turns = MagicMock()
    manager.pause_active_turns = AsyncMock()
    manager.resume = AsyncMock()
    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(network_events)
    await app.start()
    probe = _probe(app, [], threshold=1)

    await probe.observe(False)
    for _ in range(50):
        if manager.pause_active_turns.await_count:
            break
        await asyncio.sleep(0)
    manager.hold_new_turns.assert_not_called()
    manager.pause_active_turns.assert_not_awaited()
    manager.wake_model_recovery.assert_not_called()

    await probe.observe(True)
    for _ in range(50):
        if manager.wake_model_recovery.call_count:
            break
        await asyncio.sleep(0)
    manager.resume.assert_not_awaited()
    manager.wake_model_recovery.assert_called_once()
    await app.close()


@pytest.mark.asyncio
async def test_effective_link_loss_drives_offline_state_immediately() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    probe = _probe(app, [], threshold=3)
    facts = ConnectivityFacts(
        network_link_available=False,
        internet_reachable=False,
        auth_reachable=False,
        gateway_reachable=False,
        reasons={"network_link_available": "network_link_unavailable"},
        latency_ms={},
        checked_at="2026-08-23T00:00:00+00:00",
    )

    await probe.observe_connectivity(facts)

    assert probe.state is NetworkState.OFFLINE
    assert seen[-1].to_state is NetworkState.OFFLINE


@pytest.mark.asyncio
async def test_probe_exception_treated_as_failure() -> None:
    app = RuntimeEventApp()
    probe = NetworkProbe(
        publisher=NetworkPublisher(app),
        probe_fn=_raise,
        threshold=1,
    )
    await probe.tick()
    assert probe.state is NetworkState.GATEWAY_UNREACHABLE


async def _raise() -> bool:
    raise RuntimeError("boom")
