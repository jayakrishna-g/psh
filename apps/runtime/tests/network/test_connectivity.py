from __future__ import annotations

import socket
from collections import namedtuple

import httpx
import local_runtime.gateway.health as gateway_health
import local_runtime.network.connectivity as connectivity
import pytest
from local_runtime.network.connectivity import (
    ConnectivityFacts,
    ConnectivityStabilizer,
)

_Address = namedtuple("Address", "family address netmask broadcast ptp")
_Stats = namedtuple("Stats", "isup duplex speed mtu flags")


def _facts(**overrides: object) -> ConnectivityFacts:
    values: dict[str, object] = {
        "network_link_available": True,
        "internet_reachable": True,
        "auth_reachable": True,
        "gateway_reachable": True,
        "reasons": {},
        "latency_ms": {},
        "checked_at": "2026-08-23T00:00:00+00:00",
    }
    values.update(overrides)
    return ConnectivityFacts(**values)


def _configure_health(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gateway_health, "_gateway_url", "https://gateway.test")
    monkeypatch.setattr(gateway_health, "_registry_url", None)
    monkeypatch.setattr(gateway_health, "_supabase_url", "https://auth.test")
    monkeypatch.setattr(gateway_health, "_supabase_anon_key", "anon-key")
    monkeypatch.setattr(gateway_health, "_internet_probe_url", "https://public.test/simple/")
    monkeypatch.setattr(gateway_health, "_gateway_reachable", None)
    monkeypatch.setattr(gateway_health, "_connectivity_status", None)
    monkeypatch.setattr(
        gateway_health,
        "_connectivity_stabilizer",
        ConnectivityStabilizer(failure_threshold=1),
    )
    monkeypatch.setattr(gateway_health, "_connectivity_observer", None)
    monkeypatch.setattr(gateway_health, "_gateway_check_generation", 0)
    monkeypatch.setattr(gateway_health, "_gateway_committed_generation", 0)
    monkeypatch.setattr(gateway_health, "_gateway_monitor_epoch", 1)
    monkeypatch.setattr(gateway_health, "has_active_network_interface", lambda: True)


def test_active_non_loopback_interface_reports_link_available(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        connectivity.psutil,
        "net_if_stats",
        lambda: {"Wi-Fi": _Stats(True, 0, 0, 1500, "up")},
    )
    monkeypatch.setattr(
        connectivity.psutil,
        "net_if_addrs",
        lambda: {"Wi-Fi": [_Address(socket.AF_INET, "10.0.0.8", None, None, None)]},
    )

    assert connectivity.has_active_network_interface() is True


def test_only_loopback_interface_reports_link_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        connectivity.psutil,
        "net_if_stats",
        lambda: {"Loopback": _Stats(True, 0, 0, 1500, "up")},
    )
    monkeypatch.setattr(
        connectivity.psutil,
        "net_if_addrs",
        lambda: {"Loopback": [_Address(socket.AF_INET, "127.0.0.1", None, None, None)]},
    )

    assert connectivity.has_active_network_interface() is False


def test_transient_remote_failure_does_not_change_effective_facts() -> None:
    stabilizer = ConnectivityStabilizer(failure_threshold=3)
    assert stabilizer.update(_facts()).effective.gateway_reachable is True

    status = stabilizer.update(
        _facts(
            gateway_reachable=False,
            reasons={"gateway_reachable": "timeout"},
        )
    )

    assert status.observed.gateway_reachable is False
    assert status.effective.gateway_reachable is True
    assert status.effective.reasons == {}


def test_three_remote_failures_commit_and_success_recovers_immediately() -> None:
    stabilizer = ConnectivityStabilizer(failure_threshold=3)
    failed = _facts(
        auth_reachable=False,
        reasons={"auth_reachable": "socket_forbidden"},
    )

    assert stabilizer.update(failed).effective.auth_reachable is None
    assert stabilizer.update(failed).effective.auth_reachable is None
    status = stabilizer.update(failed)
    assert status.effective.auth_reachable is False
    assert status.effective.reasons["auth_reachable"] == "socket_forbidden"
    assert stabilizer.update(_facts()).effective.auth_reachable is True


def test_gateway_recovery_clears_skipped_diagnostic_failures() -> None:
    stabilizer = ConnectivityStabilizer(failure_threshold=1)
    failed = stabilizer.update(
        _facts(
            internet_reachable=False,
            gateway_reachable=False,
            reasons={
                "internet_reachable": "timeout",
                "gateway_reachable": "timeout",
            },
        )
    )
    assert failed.effective.internet_reachable is False

    recovered = stabilizer.update(
        _facts(
            internet_reachable=None,
            gateway_reachable=True,
        )
    )

    assert recovered.effective.internet_reachable is None
    assert recovered.effective.gateway_reachable is True
    assert recovered.effective.reasons == {}


def test_hard_link_loss_is_immediate_and_clears_held_remote_success() -> None:
    stabilizer = ConnectivityStabilizer(failure_threshold=3)
    stabilizer.update(_facts())

    status = stabilizer.update(
        _facts(
            network_link_available=False,
            internet_reachable=False,
            auth_reachable=False,
            gateway_reachable=False,
        )
    )

    assert status.effective.network_link_available is False
    assert status.effective.internet_reachable is False
    assert status.effective.auth_reachable is False
    assert status.effective.gateway_reachable is False


def test_remote_success_promotes_link_without_overwriting_internet_failure() -> None:
    normalized = connectivity.normalize_observation(
        _facts(
            network_link_available=False,
            internet_reachable=False,
            auth_reachable=True,
            gateway_reachable=False,
        )
    )

    assert normalized.network_link_available is True
    assert normalized.internet_reachable is False
    assert normalized.auth_reachable is True
    assert normalized.gateway_reachable is False


def test_public_internet_success_promotes_link_from_adapter_false() -> None:
    normalized = connectivity.normalize_observation(
        _facts(
            network_link_available=False,
            internet_reachable=True,
            auth_reachable=False,
            gateway_reachable=False,
        )
    )

    assert normalized.network_link_available is True
    assert normalized.internet_reachable is True


@pytest.mark.asyncio
async def test_internet_auth_health_and_gateway_are_independent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Client:
        async def head(self, url: str):
            if "public.test" in url:
                return type("Response", (), {"status_code": 200})()
            return type("Response", (), {"status_code": 503})()

        async def get(self, url: str, **_kwargs: object):
            assert url == "https://auth.test/auth/v1/health"
            return type("Response", (), {"status_code": 200})()

    _configure_health(monkeypatch)

    await gateway_health.refresh_gateway_health(client=Client())

    status = gateway_health.connectivity_status()
    assert status.effective.internet_reachable is True
    assert status.effective.auth_reachable is True
    assert status.effective.gateway_reachable is False


@pytest.mark.asyncio
async def test_windows_socket_forbidden_is_classified_per_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Client:
        async def head(self, _url: str):
            raise httpx.ConnectError(
                "[WinError 10013] An attempt was made to access a socket in a way forbidden"
            )

        async def get(self, _url: str, **_kwargs: object):
            raise httpx.ConnectError(
                "[WinError 10013] An attempt was made to access a socket in a way forbidden"
            )

    _configure_health(monkeypatch)

    await gateway_health.refresh_gateway_health(client=Client())

    status = gateway_health.connectivity_status()
    assert status.effective.network_link_available is True
    assert status.effective.internet_reachable is False
    assert status.effective.auth_reachable is False
    assert status.effective.reasons["auth_reachable"] == "socket_forbidden"
    assert status.effective.reasons["gateway_reachable"] == "socket_forbidden"
