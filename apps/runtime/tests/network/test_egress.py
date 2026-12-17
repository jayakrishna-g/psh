"""Rebuilding this process's egress after a network transition.

These cover the 2026-09-07 CorpLink failure shape: the daemon's outbound HTTPS
was dead for hours while other processes on the same machine reached the same
hosts, because a process that outlives a network transition keeps handing
requests to connections the tunnel no longer carries.
"""

from __future__ import annotations

import local_runtime.network.egress as egress
import pytest
from local_runtime.network.egress import (
    EgressRecycler,
    clear_egress_resets,
    is_per_process_egress_failure,
    log_egress_diagnosis,
    register_egress_reset,
    registered_egress_resets,
    reset_egress,
)


class _Clock:
    """A monotonic clock the test advances by hand."""

    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture(autouse=True)
def _clean_hooks() -> None:
    """Hooks are process-wide; a leaked one would reach the next test."""

    clear_egress_resets()
    yield
    clear_egress_resets()


# ── Recycle policy ──────────────────────────────────────────────────────────


def test_a_short_run_of_failures_does_not_rebuild() -> None:
    # The gateway flaps under exactly these conditions — five false/true flips
    # in six minutes during the incident. Rebuilding on one bad round would
    # throw away working connections every time a probe was unlucky.
    recycler = EgressRecycler(failure_threshold=5, clock=_Clock())

    for _ in range(4):
        assert recycler.record_failure() is False


def test_a_sustained_run_of_failures_rebuilds() -> None:
    recycler = EgressRecycler(failure_threshold=5, clock=_Clock())

    results = [recycler.record_failure() for _ in range(5)]
    assert results == [False, False, False, False, True]


def test_a_success_interrupts_the_run() -> None:
    # A round that succeeded proves the current connections are usable, so the
    # count toward "these sockets are stale" starts over.
    recycler = EgressRecycler(failure_threshold=3, clock=_Clock())

    assert recycler.record_failure() is False
    assert recycler.record_failure() is False
    recycler.record_success()
    assert recycler.consecutive_failures == 0
    assert recycler.record_failure() is False


def test_the_cooldown_prevents_a_reconnect_storm() -> None:
    # A link that is down for an hour would otherwise rebuild every 15 s
    # forever. Past the first rebuild the problem is not stale sockets.
    clock = _Clock()
    recycler = EgressRecycler(failure_threshold=2, cooldown_seconds=60.0, clock=clock)

    recycler.record_failure()
    assert recycler.record_failure() is True

    clock.advance(30.0)
    recycler.record_failure()
    assert recycler.record_failure() is False


def test_the_cooldown_expires() -> None:
    clock = _Clock()
    recycler = EgressRecycler(failure_threshold=2, cooldown_seconds=60.0, clock=clock)

    recycler.record_failure()
    assert recycler.record_failure() is True

    clock.advance(61.0)
    recycler.record_failure()
    assert recycler.record_failure() is True


def test_a_rebuild_restarts_the_failure_count() -> None:
    # Otherwise the threshold would mean "every round from here on" rather than
    # "another N failed rounds".
    clock = _Clock()
    recycler = EgressRecycler(failure_threshold=2, cooldown_seconds=0.0, clock=clock)

    recycler.record_failure()
    assert recycler.record_failure() is True
    assert recycler.consecutive_failures == 0


def test_a_success_does_not_clear_the_cooldown() -> None:
    # A link that recovers and fails again a second later has not proved the
    # sockets are at fault, and rebuilding twice in that window helps nothing.
    clock = _Clock()
    recycler = EgressRecycler(failure_threshold=1, cooldown_seconds=60.0, clock=clock)

    assert recycler.record_failure() is True
    recycler.record_success()
    clock.advance(1.0)
    assert recycler.record_failure() is False


def test_reset_forgets_the_cooldown_as_well() -> None:
    # A monitor restarted against a different target inherits nothing: the old
    # process's cooldown must not suppress a rebuild the new one needs.
    clock = _Clock()
    recycler = EgressRecycler(failure_threshold=1, cooldown_seconds=60.0, clock=clock)

    assert recycler.record_failure() is True
    recycler.reset()
    assert recycler.record_failure() is True


def test_invalid_policy_is_rejected_at_construction() -> None:
    with pytest.raises(ValueError):
        EgressRecycler(failure_threshold=0)
    with pytest.raises(ValueError):
        EgressRecycler(cooldown_seconds=-1.0)


# ── Reset hooks ─────────────────────────────────────────────────────────────


async def test_every_registered_pool_is_reset() -> None:
    # The connectivity loop notices the failure, but the pool the user actually
    # experiences is the gateway proxy's. Both have to be rebuilt.
    called: list[str] = []

    async def drop_a() -> None:
        called.append("a")

    async def drop_b() -> None:
        called.append("b")

    register_egress_reset("a", drop_a)
    register_egress_reset("b", drop_b)

    assert await reset_egress("test") == 2
    assert called == ["a", "b"]


async def test_one_failing_hook_does_not_stop_the_others() -> None:
    # This runs on the recovery path. Closing is best-effort by nature — the
    # socket may already be gone, which is the reason we are here.
    called: list[str] = []

    async def explodes() -> None:
        raise OSError("socket already gone")

    async def works() -> None:
        called.append("works")

    register_egress_reset("explodes", explodes)
    register_egress_reset("works", works)

    assert await reset_egress("test") == 1
    assert called == ["works"]


async def test_unregistering_removes_the_hook() -> None:
    called: list[str] = []

    async def drop() -> None:
        called.append("drop")

    unregister = register_egress_reset("drop", drop)
    unregister()

    assert registered_egress_resets() == ()
    assert await reset_egress("test") == 0
    assert called == []


async def test_unregistering_twice_is_harmless() -> None:
    async def drop() -> None:
        return None

    unregister = register_egress_reset("drop", drop)
    unregister()
    unregister()


async def test_reset_with_no_hooks_is_a_no_op() -> None:
    assert await reset_egress("test") == 0


# ── Diagnosis ───────────────────────────────────────────────────────────────

_ALL_REMOTE = (
    "auth_reachable",
    "gateway_reachable",
    "internet_reachable",
)


def _all_timeouts() -> dict[str, str]:
    return dict.fromkeys(_ALL_REMOTE, "timeout")


def test_the_incident_signature_is_recognized() -> None:
    # Every remote target timing out while the machine has a usable interface:
    # four unrelated hosts, including a public package mirror, do not fail
    # together for any reason that is not local to this process.
    assert is_per_process_egress_failure(
        network_link_available=True,
        reasons=_all_timeouts(),
        remote_facts=_ALL_REMOTE,
    )


def test_a_dead_link_is_not_a_per_process_failure() -> None:
    # The claim is "other processes on this host are fine". With no usable
    # interface, they are not.
    assert not is_per_process_egress_failure(
        network_link_available=False,
        reasons=_all_timeouts(),
        remote_facts=_ALL_REMOTE,
    )


def test_an_unknown_link_state_is_not_enough() -> None:
    assert not is_per_process_egress_failure(
        network_link_available=None,
        reasons=_all_timeouts(),
        remote_facts=_ALL_REMOTE,
    )


def test_a_refusal_is_not_the_signature() -> None:
    # Timeouts specifically. A refused connection means something answered,
    # which points at a server or a firewall rather than a black-holed flow.
    reasons = _all_timeouts()
    reasons["gateway_reachable"] = "connection_refused"
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons=reasons,
        remote_facts=_ALL_REMOTE,
    )


def test_a_tls_failure_is_not_the_signature() -> None:
    # A TLS error is the separate corporate-trust defect and has its own fix;
    # conflating them would point the next investigation at the wrong one.
    reasons = _all_timeouts()
    reasons["gateway_reachable"] = "tls_error"
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons=reasons,
        remote_facts=_ALL_REMOTE,
    )


def test_one_probe_succeeding_disproves_it() -> None:
    # A successful probe contributes no reason, so it fails the all-timeout
    # test on its own — and it proves this process's egress works.
    reasons = _all_timeouts()
    del reasons["auth_reachable"]
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons=reasons,
        remote_facts=_ALL_REMOTE,
    )


def test_a_single_probe_is_too_little_evidence() -> None:
    # One target timing out is unremarkable — that target may just be down.
    # The claim is about unrelated targets failing together.
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons={"gateway_reachable": "timeout"},
        remote_facts=("gateway_reachable",),
    )


def test_no_probes_at_all_is_not_a_diagnosis() -> None:
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons={},
        remote_facts=(),
    )


def test_the_marker_is_logged_for_the_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The point is a self-annotating support bundle: nobody should have to
    # reconstruct the process-vs-process contrast by hand again.
    logged: list[tuple[str, dict[str, object]]] = []

    class _Logger:
        def warning(self, event: str, **kwargs: object) -> None:
            logged.append((event, kwargs))

    monkeypatch.setattr(egress, "logger", _Logger())

    assert log_egress_diagnosis(
        network_link_available=True,
        reasons=_all_timeouts(),
        remote_facts=_ALL_REMOTE,
        latency_ms=dict.fromkeys(_ALL_REMOTE, 3_000),
        gateway_url="https://gateway.test",
    )
    assert logged[0][0] == "per_process_egress_failure_suspected"
    assert logged[0][1]["gateway_url"] == "https://gateway.test"


def test_the_marker_is_not_logged_otherwise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logged: list[str] = []

    class _Logger:
        def warning(self, event: str, **kwargs: object) -> None:
            logged.append(event)

    monkeypatch.setattr(egress, "logger", _Logger())

    assert not log_egress_diagnosis(
        network_link_available=False,
        reasons=_all_timeouts(),
        remote_facts=_ALL_REMOTE,
    )
    assert logged == []


def test_an_immediate_connect_failure_is_also_the_signature() -> None:
    # The 2026-09-08 shape: the daemon's probes failed in 2-15 ms with a
    # connect error rather than timing out at the 3 s deadline, while a freshly
    # started process reached the same hosts. Keying the detector on timeouts
    # alone meant it could not fire on the failure users were actually hitting.
    assert is_per_process_egress_failure(
        network_link_available=True,
        reasons=dict.fromkeys(_ALL_REMOTE, "connection_failed"),
        remote_facts=_ALL_REMOTE,
    )


def test_named_unreachable_reasons_are_the_signature() -> None:
    for reason in ("network_unreachable", "host_unreachable"):
        assert is_per_process_egress_failure(
            network_link_available=True,
            reasons=dict.fromkeys(_ALL_REMOTE, reason),
            remote_facts=_ALL_REMOTE,
        )


def test_mixed_no_answer_reasons_are_the_signature() -> None:
    # Probes need not fail identically. Each of these means nothing came back.
    reasons = dict(
        zip(
            _ALL_REMOTE,
            ("timeout", "network_unreachable", "host_unreachable"),
            strict=True,
        )
    )
    assert is_per_process_egress_failure(
        network_link_available=True,
        reasons=reasons,
        remote_facts=_ALL_REMOTE,
    )


def test_a_named_refusal_is_still_not_the_signature() -> None:
    # Now that refusals are classified by name rather than collapsed into the
    # catch-all, they must stay excluded for the original reason: something
    # answered, so the flow is not black-holed.
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons=dict.fromkeys(_ALL_REMOTE, "connection_refused"),
        remote_facts=_ALL_REMOTE,
    )


def test_a_blocked_socket_is_not_the_signature() -> None:
    # socket_forbidden is the blocked-by-policy defect with its own desktop
    # copy; recycling this process's connections would not clear it.
    assert not is_per_process_egress_failure(
        network_link_available=True,
        reasons=dict.fromkeys(_ALL_REMOTE, "socket_forbidden"),
        remote_facts=_ALL_REMOTE,
    )
