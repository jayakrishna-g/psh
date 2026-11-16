"""Observed and stable connectivity facts shared with Runtime clients."""

from __future__ import annotations

import ipaddress
import socket
from dataclasses import asdict, dataclass, replace
from typing import Any

import psutil

DEFAULT_INTERNET_PROBE_URL = "https://pypi.org/simple/"

_REMOTE_FACTS = (
    "internet_reachable",
    "auth_reachable",
    "gateway_reachable",
)


@dataclass(frozen=True, slots=True)
class ConnectivityFacts:
    """One connectivity sample.

    Facts are independent: reaching the public Internet does not prove
    the sign-in service or the gateway is healthy, and an active adapter does not prove Internet access.
    """

    network_link_available: bool | None
    internet_reachable: bool | None
    auth_reachable: bool | None
    gateway_reachable: bool | None
    reasons: dict[str, str]
    latency_ms: dict[str, int]
    checked_at: str | None

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class ConnectivityStatus:
    """Latest raw sample plus the debounced facts clients should act on."""

    observed: ConnectivityFacts
    effective: ConnectivityFacts

    def as_dict(self) -> dict[str, Any]:
        return {
            "observed": self.observed.as_dict(),
            "effective": self.effective.as_dict(),
        }


def unknown_facts() -> ConnectivityFacts:
    return ConnectivityFacts(
        network_link_available=None,
        internet_reachable=None,
        auth_reachable=None,
        gateway_reachable=None,
        reasons={},
        latency_ms={},
        checked_at=None,
    )


def checking_status() -> ConnectivityStatus:
    unknown = unknown_facts()
    return ConnectivityStatus(observed=unknown, effective=unknown)


def normalize_observation(facts: ConnectivityFacts) -> ConnectivityFacts:
    """Promote facts only when a successful remote response proves them.

    Any successful remote probe proves a usable network link even if local
    adapter inspection was unavailable. It does not overwrite the independent
    public-Internet, sign-in service, or gateway observations.
    """

    remote_success = any(getattr(facts, name) is True for name in _REMOTE_FACTS)
    if not remote_success:
        return facts
    return replace(
        facts,
        network_link_available=True,
    )


class ConnectivityStabilizer:
    """Debounce remote failures while accepting recoveries immediately."""

    def __init__(self, *, failure_threshold: int = 3) -> None:
        if failure_threshold < 1:
            raise ValueError("failure_threshold must be positive")
        self._failure_threshold = failure_threshold
        self._effective = unknown_facts()
        self._failure_counts = dict.fromkeys(_REMOTE_FACTS, 0)

    def reset(self) -> None:
        self._effective = unknown_facts()
        for name in _REMOTE_FACTS:
            self._failure_counts[name] = 0

    def update(self, observed: ConnectivityFacts) -> ConnectivityStatus:
        observed = normalize_observation(observed)
        effective_values: dict[str, bool | None] = {
            "network_link_available": observed.network_link_available,
        }
        effective_reasons: dict[str, str] = {}

        for name in _REMOTE_FACTS:
            sample = getattr(observed, name)
            current = getattr(self._effective, name)
            if sample is True:
                self._failure_counts[name] = 0
                effective_values[name] = True
            elif sample is False:
                self._failure_counts[name] += 1
                if self._failure_counts[name] >= self._failure_threshold:
                    effective_values[name] = False
                    if reason := observed.reasons.get(name):
                        effective_reasons[name] = reason
                else:
                    effective_values[name] = current
            else:
                self._failure_counts[name] = 0
                effective_values[name] = current

        # The Internet check is a diagnostic that is skipped
        # when the gateway succeeds. Clear any older diagnostic failure at
        # that point so consumers cannot display a stale diagnosis beside a
        # fresh primary-target result.
        if observed.gateway_reachable is True:
            if observed.internet_reachable is None:
                self._failure_counts["internet_reachable"] = 0
                effective_values["internet_reachable"] = None

        # A confirmed hard link loss is immediate and stronger than held remote
        # successes from previous samples.
        if observed.network_link_available is False:
            for name in _REMOTE_FACTS:
                effective_values[name] = False
                effective_reasons[name] = observed.reasons.get(
                    "network_link_available",
                    "network_link_unavailable",
                )

        self._effective = ConnectivityFacts(
            **effective_values,
            reasons=effective_reasons,
            latency_ms=observed.latency_ms,
            checked_at=observed.checked_at,
        )
        return ConnectivityStatus(observed=observed, effective=self._effective)


def has_active_network_interface() -> bool | None:
    """Return whether a non-loopback interface has a usable IP address.

    This detects link availability only. It deliberately does not claim the
    machine can reach the Internet.
    """

    try:
        stats = psutil.net_if_stats()
        addresses = psutil.net_if_addrs()
    except (OSError, RuntimeError, psutil.Error):
        return None

    for name, interface_addresses in addresses.items():
        if not stats.get(name) or not stats[name].isup:
            continue
        for address in interface_addresses:
            if address.family not in {socket.AF_INET, socket.AF_INET6}:
                continue
            raw_address = address.address.split("%", 1)[0]
            try:
                ip = ipaddress.ip_address(raw_address)
            except ValueError:
                continue
            if not (ip.is_loopback or ip.is_unspecified or ip.is_link_local):
                return True
    return False
