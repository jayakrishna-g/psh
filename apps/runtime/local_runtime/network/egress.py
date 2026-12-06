"""Rebuilding this process's outbound HTTP state after a network transition.

A long-lived daemon that survives a network transition does not automatically
survive it *well*. On 2026-09-07 two Windows hosts on a CorpLink full-tunnel VPN
showed the failure this module exists to break: the runtime daemon's outbound
HTTPS was dead for hours — all four independent probe targets timing out at the
3 s deadline — while Chromium and freshly started PowerShell processes reached
the very same hosts, from the same machines, in the same minutes. The failure
was bound to one process from its first probe round, and it healed on its own
once that process's flows were rebuilt.

Two mechanisms produce that shape and the bundles cannot separate them: the VPN
data path holding stale per-flow state for connections opened before a tunnel
re-handshake, and this process's own pooled connections going bad after the
route underneath them changed. They are not mutually exclusive and they have the
same remedy — stop reusing the sockets. Today the connectivity loop builds one
`httpx2.AsyncClient` for the entire process lifetime and the gateway proxy builds
one lazily and keeps it forever, so nothing here ever rebuilds anything.

The recycler is deliberately reluctant. Recycling costs a fresh TCP and TLS
handshake on the next request, and the gateway flaps under exactly these
conditions, so it fires only after a run of consecutive failed rounds and then
not again until a cooldown has passed. It is pure and clock-injectable so the
policy can be tested without waiting a minute.
"""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

#: Consecutive failing probe rounds before the egress is rebuilt. At the 3 s
#: retry cadence used while unhealthy this is roughly 15 s of sustained
#: failure — long enough that a single dropped probe or one flap cannot trigger
#: it, short enough to beat a user reaching for the restart.
DEFAULT_FAILURE_THRESHOLD = 5

#: Minimum seconds between two rebuilds. Without this, a link that is down for
#: an hour would rebuild every 15 s forever, which is a reconnect storm rather
#: than a recovery: past the first rebuild the problem is not stale sockets.
DEFAULT_COOLDOWN_SECONDS = 60.0

EgressReset = Callable[[], Awaitable[None]]


class EgressRecycler:
    """Decides when this process should rebuild its outbound connections.

    `record_failure` returns True exactly on the rounds where a rebuild should
    happen; the caller owns the rebuild itself. Keeping the decision separate
    from the action is what lets the policy be tested directly, and what lets
    one decision drive several unrelated clients.
    """

    def __init__(
        self,
        *,
        failure_threshold: int = DEFAULT_FAILURE_THRESHOLD,
        cooldown_seconds: float = DEFAULT_COOLDOWN_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if failure_threshold < 1:
            raise ValueError("failure_threshold must be positive")
        if cooldown_seconds < 0:
            raise ValueError("cooldown_seconds must not be negative")
        self._failure_threshold = failure_threshold
        self._cooldown_seconds = cooldown_seconds
        self._clock = clock
        self._consecutive_failures = 0
        self._last_recycle_at: float | None = None

    @property
    def consecutive_failures(self) -> int:
        return self._consecutive_failures

    @property
    def last_recycle_at(self) -> float | None:
        return self._last_recycle_at

    def record_success(self) -> None:
        """A round succeeded: the current connections are demonstrably usable.

        The cooldown is intentionally *not* cleared. A link that recovers and
        fails again a second later has not proved the sockets are the problem,
        and rebuilding twice in that window helps nothing.
        """

        self._consecutive_failures = 0

    def record_failure(self) -> bool:
        """A round failed. Returns True when the caller should rebuild egress."""

        self._consecutive_failures += 1
        if self._consecutive_failures < self._failure_threshold:
            return False

        now = self._clock()
        if self._last_recycle_at is not None:
            if now - self._last_recycle_at < self._cooldown_seconds:
                return False

        self._last_recycle_at = now
        # Start the next run from zero so the threshold means "another N failed
        # rounds", not "every round from here on".
        self._consecutive_failures = 0
        return True

    def reset(self) -> None:
        """Forget all history, including the cooldown.

        For a monitor that is being restarted against a different target — the
        previous process's failure run says nothing about the new one.
        """

        self._consecutive_failures = 0
        self._last_recycle_at = None


# ── Process-wide reset hooks ────────────────────────────────────────────────
#
# The connectivity loop is what notices the failure, but its own client is not
# the one carrying user traffic: the gateway proxy holds a separate pooled
# client for the metadata and chat calls, and that is the pool whose staleness
# the user actually experiences as "Cairnly cannot reach the server". So the loop
# publishes the decision and every holder of long-lived connections subscribes.

_reset_hooks: dict[int, tuple[str, EgressReset]] = {}
_next_hook_id = 0


def register_egress_reset(name: str, reset: EgressReset) -> Callable[[], None]:
    """Register a callback that drops this process's pooled connections.

    Returns an unregister function. The callback must be safe to call at any
    time, including when it holds nothing — dropping a client that was never
    built is a no-op, not an error.
    """

    global _next_hook_id
    _next_hook_id += 1
    hook_id = _next_hook_id
    _reset_hooks[hook_id] = (name, reset)

    def unregister() -> None:
        _reset_hooks.pop(hook_id, None)

    return unregister


def registered_egress_resets() -> tuple[str, ...]:
    """Names of the currently registered hooks, for logging and tests."""

    return tuple(name for name, _ in _reset_hooks.values())


def clear_egress_resets() -> None:
    """Drop every hook. Used when the runtime tears its network layer down."""

    _reset_hooks.clear()


async def reset_egress(reason: str) -> int:
    """Invoke every reset hook. Returns how many ran without raising.

    A hook that raises is logged and stepped over: this runs on the recovery
    path, and one client refusing to close must not stop the others from being
    rebuilt. Closing is best-effort by nature — the socket may already be gone,
    which is the whole reason we are here.
    """

    hooks = list(_reset_hooks.values())
    if not hooks:
        return 0

    logger.info(
        "egress_reset",
        reason=reason,
        hooks=[name for name, _ in hooks],
    )
    succeeded = 0
    for name, reset in hooks:
        try:
            await reset()
            succeeded += 1
        except Exception:
            logger.warning("egress_reset_hook_failed", hook=name, exc_info=True)
    return succeeded


# ── Diagnosis ───────────────────────────────────────────────────────────────


#: Reasons consistent with this process's outbound flows being black-holed.
#:
#: The 2026-09-07 incident showed every probe timing out at the deadline, and
#: that was the only shape this detector accepted. The 2026-09-08 incidents on
#: the same machine failed the other way — an immediate connect error in 2-15 ms
#: rather than a 3 s timeout — so the detector could not fire on the failure
#: users were actually hitting. Both shapes mean the same thing: nothing came
#: back from unrelated hosts while the interface is up.
#:
#: `connection_refused` is deliberately absent. Something answered, which points
#: at a server or a firewall rather than a dead flow — the distinction
#: `test_a_refusal_is_not_the_signature` exists to protect. `dns_failed`,
#: `tls_failed`, `proxy_failed` and `socket_forbidden` are each a different
#: defect with a different fix, and folding them in here would point the next
#: investigation at the wrong one.
PER_PROCESS_EGRESS_REASONS = frozenset(
    {
        "timeout",
        "connection_failed",
        "network_unreachable",
        "host_unreachable",
    }
)

#: Fewest attempted probes that can carry the diagnosis. One target timing out
#: is an unremarkable event — that target may simply be down. The claim here is
#: about unrelated targets failing together, so it needs more than one.
MINIMUM_PROBES_FOR_DIAGNOSIS = 2


def is_per_process_egress_failure(
    *,
    network_link_available: bool | None,
    reasons: dict[str, str],
    remote_facts: tuple[str, ...],
    minimum_probes: int = MINIMUM_PROBES_FOR_DIAGNOSIS,
) -> bool:
    """Whether this round looks like egress broken for this process alone.

    The signature from the incidents: every remote target failed without an
    answer — not refused, not a TLS error, not an HTTP status, but nothing came
    back, whether the probe timed out at the deadline or the connect was
    rejected outright — while the machine plainly has a usable network
    interface. A real link failure does not look like this (the interface check
    fails, or the errors are refusals); a server outage does not either (four
    unrelated targets, including a public package mirror, do not fail together).

    `remote_facts` should be the probes that were actually attempted this round.
    A probe that succeeded contributes no reason, so it fails the all-timeout
    test on its own and no separate success check is needed.

    `remote_facts` is passed in rather than imported so this stays independent
    of the connectivity module's own naming, and so a caller can ask about a
    subset when diagnostics were skipped.
    """

    if network_link_available is not True:
        return False
    if len(remote_facts) < minimum_probes:
        return False
    return all(reasons.get(fact) in PER_PROCESS_EGRESS_REASONS for fact in remote_facts)


def log_egress_diagnosis(
    *,
    network_link_available: bool | None,
    reasons: dict[str, str],
    remote_facts: tuple[str, ...],
    latency_ms: dict[str, int] | None = None,
    **context: Any,
) -> bool:
    """Emit the self-annotating marker when this round has the signature.

    The point is the next support bundle: a report whose probes are all green
    while the daemon's own health shows four timeouts should not need someone
    to reconstruct the contrast by hand. Returns whether the marker was logged.
    """

    if not is_per_process_egress_failure(
        network_link_available=network_link_available,
        reasons=reasons,
        remote_facts=remote_facts,
    ):
        return False

    logger.warning(
        "per_process_egress_failure_suspected",
        detail=(
            "every remote probe failed without an answer while this machine "
            "has a usable network interface; other processes on this host may "
            "still reach the same hosts. This is the signature of stale "
            "per-flow VPN state or a bad local connection pool, not a server "
            "or link outage."
        ),
        probes=list(remote_facts),
        latency_ms=latency_ms or {},
        **context,
    )
    return True
