"""Background probes for the Runtime's hosted dependencies."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx2
import structlog
from local_runtime.network.connectivity import (
    DEFAULT_INTERNET_PROBE_URL,
    ConnectivityFacts,
    ConnectivityStabilizer,
    ConnectivityStatus,
    checking_status,
    has_active_network_interface,
)
from local_runtime.network.egress import (
    EgressRecycler,
    log_egress_diagnosis,
    reset_egress,
)
from local_runtime.network.failures import connectivity_failure_reason
from local_runtime.network.http import make_http_client
from local_runtime.network.tls import reset_ssl_context

logger = structlog.get_logger(__name__)

GATEWAY_CHECK_INTERVAL = 15
GATEWAY_RETRY_INTERVAL = 3
GATEWAY_REQUEST_TIMEOUT = 3.0


@dataclass(frozen=True, slots=True)
class _ProbeResult:
    reachable: bool | None
    reason: str | None
    latency_ms: int | None


ConnectivityObserver = Callable[[ConnectivityFacts], Awaitable[None]]

_gateway_reachable: bool | None = None
_connectivity_status: ConnectivityStatus | None = None
_connectivity_stabilizer = ConnectivityStabilizer()
_gateway_check_task: asyncio.Task[None] | None = None
_gateway_url: str | None = None
_registry_url: str | None = None
_supabase_url: str | None = None
_supabase_anon_key: str | None = None
_internet_probe_url: str | None = DEFAULT_INTERNET_PROBE_URL
_connectivity_observer: ConnectivityObserver | None = None
_gateway_check_generation = 0
_gateway_committed_generation = 0
_gateway_monitor_epoch = 0
#: Decides when this process should rebuild its outbound connections. The loop
#: below owns the rebuild; this only says when.
_egress_recycler = EgressRecycler()

#: Remote probes that are attempted on a failing round. The Internet diagnostic
#: is included because a gateway failure always triggers it, so a round that is
#: failing has results for all three.
_ALL_REMOTE_PROBES = (
    "auth_reachable",
    "gateway_reachable",
    "internet_reachable",
)


def next_gateway_check_delay(*, reachable: bool) -> int:
    """Poll quickly while disconnected, then return to the normal cadence."""

    return GATEWAY_CHECK_INTERVAL if reachable else GATEWAY_RETRY_INTERVAL


def next_connectivity_check_delay(status: ConnectivityStatus) -> int:
    """Poll quickly until every continuously monitored target is healthy."""

    observed = status.observed
    if observed.network_link_available is False:
        return GATEWAY_RETRY_INTERVAL

    configured_facts = (
        (_supabase_url, observed.auth_reachable),
        (_gateway_url or _registry_url, observed.gateway_reachable),
    )
    if any(url and reachable is not True for url, reachable in configured_facts):
        return GATEWAY_RETRY_INTERVAL
    return GATEWAY_CHECK_INTERVAL


async def _request_probe(
    request: Callable[[], Awaitable[httpx2.Response]],
    *,
    success: Callable[[int], bool],
) -> _ProbeResult:
    started = time.perf_counter()
    try:
        response = await request()
        reachable = success(response.status_code)
        return _ProbeResult(
            reachable=reachable,
            reason=None if reachable else f"http_{response.status_code}",
            latency_ms=round((time.perf_counter() - started) * 1_000),
        )
    except Exception as exc:
        return _ProbeResult(
            reachable=False,
            reason=connectivity_failure_reason(exc),
            latency_ms=round((time.perf_counter() - started) * 1_000),
        )


async def _resolve_gateway_url() -> str | None:
    if _gateway_url:
        return _gateway_url
    if not _registry_url:
        return None
    try:
        from cairnly_sdk.discovery.locator import get_default_locator

        return await get_default_locator().resolve_optional("api-gateway")
    except Exception:
        return None


async def _run_probe_group(
    probes: dict[str, Callable[[], Coroutine[Any, Any, _ProbeResult]]],
) -> dict[str, _ProbeResult]:
    """Run one concurrent probe group under a shared deadline."""

    probe_tasks = {name: asyncio.create_task(probe()) for name, probe in probes.items()}
    try:
        done, pending = await asyncio.wait(
            probe_tasks.values(),
            timeout=GATEWAY_REQUEST_TIMEOUT,
        )
    except BaseException:
        for task in probe_tasks.values():
            task.cancel()
        await asyncio.gather(*probe_tasks.values(), return_exceptions=True)
        raise
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)

    results: dict[str, _ProbeResult] = {}
    for name, task in probe_tasks.items():
        if task in done:
            try:
                results[name] = task.result()
            except Exception as exc:  # pragma: no cover - defensive
                results[name] = _ProbeResult(
                    False,
                    connectivity_failure_reason(exc),
                    round(GATEWAY_REQUEST_TIMEOUT * 1_000),
                )
        else:
            results[name] = _ProbeResult(
                False,
                "timeout",
                round(GATEWAY_REQUEST_TIMEOUT * 1_000),
            )
    return results


async def _refresh_gateway_health(
    client: httpx2.AsyncClient,
    *,
    include_diagnostics: bool = False,
) -> bool:
    """Probe primary targets, adding route diagnostics only on gateway failure."""

    global _gateway_check_generation, _gateway_committed_generation
    global _connectivity_status, _gateway_reachable
    monitor_epoch = _gateway_monitor_epoch
    _gateway_check_generation += 1
    generation = _gateway_check_generation

    try:
        network_link_available = has_active_network_interface()
    except Exception:
        network_link_available = None

    async def probe_internet() -> _ProbeResult:
        url = _internet_probe_url
        if not url:
            return _ProbeResult(None, None, None)
        return await _request_probe(
            lambda: client.head(url),
            # Any HTTP response proves that the public route works.
            success=lambda _status: True,
        )

    async def probe_auth() -> _ProbeResult:
        auth_url = _supabase_url
        if not auth_url:
            return _ProbeResult(None, None, None)
        return await _request_probe(
            lambda: client.get(
                f"{auth_url.rstrip('/')}/auth/v1/health",
                headers={"apikey": _supabase_anon_key or ""},
            ),
            # Supabase Auth's health check; anything but 200 means sign-in is down.
            success=lambda status: status == 200,
        )

    async def probe_gateway() -> _ProbeResult:
        resolved_gateway_url = await _resolve_gateway_url()
        if not resolved_gateway_url:
            if _gateway_url or _registry_url:
                return _ProbeResult(False, "service_discovery_failed", None)
            return _ProbeResult(None, None, None)
        return await _request_probe(
            lambda: client.head(f"{resolved_gateway_url.rstrip('/')}/health"),
            # Kong owns this endpoint and its health contract is exactly 200.
            success=lambda status: status == 200,
        )

    # Auth and gateway are the continuously monitored product dependencies.
    # A user-triggered recheck includes the public-Internet diagnostic in the
    # same group so the complete result still has one three-second deadline.
    # Background checks avoid that extra request while the gateway is healthy.
    probes: dict[str, Callable[[], Coroutine[Any, Any, _ProbeResult]]] = {
        "auth_reachable": probe_auth,
        "gateway_reachable": probe_gateway,
    }
    if include_diagnostics:
        probes["internet_reachable"] = probe_internet
    results = await _run_probe_group(probes)
    gateway_failed = results["gateway_reachable"].reachable is False
    check_is_current = (
        monitor_epoch == _gateway_monitor_epoch and generation == _gateway_check_generation
    )
    if not include_diagnostics:
        if gateway_failed and check_is_current:
            results.update(await _run_probe_group({"internet_reachable": probe_internet}))
        else:
            results["internet_reachable"] = _ProbeResult(None, None, None)

    reasons = {
        name: result.reason
        for name, result in results.items()
        if result.reachable is False and result.reason is not None
    }
    latency_ms = {
        name: result.latency_ms for name, result in results.items() if result.latency_ms is not None
    }
    if network_link_available is False:
        reasons["network_link_available"] = "network_link_unavailable"

    # Self-annotate the bundle. When every remote target times out while the
    # machine plainly has a usable interface, the failure is this process's
    # egress rather than the link or the servers — the contrast that took a
    # manual log comparison to establish on 2026-09-07.
    log_egress_diagnosis(
        network_link_available=network_link_available,
        reasons=reasons,
        # Every probe that was actually attempted this round. A skipped probe
        # (unconfigured, or a diagnostic not run because the gateway was fine)
        # reports None and must not count either way.
        remote_facts=tuple(
            name for name in _ALL_REMOTE_PROBES if results[name].reachable is not None
        ),
        latency_ms=latency_ms,
        gateway_url=_gateway_url,
        registry_url=_registry_url,
    )

    observation = ConnectivityFacts(
        network_link_available=network_link_available,
        internet_reachable=results["internet_reachable"].reachable,
        auth_reachable=results["auth_reachable"].reachable,
        gateway_reachable=results["gateway_reachable"].reachable,
        reasons=reasons,
        latency_ms=latency_ms,
        checked_at=datetime.now(UTC).isoformat(),
    )

    # A user-triggered check can overlap the scheduled one. Only the newest
    # started result may advance hysteresis or replace the cached snapshot.
    if (
        monitor_epoch == _gateway_monitor_epoch
        and generation == _gateway_check_generation
        and generation >= _gateway_committed_generation
    ):
        next_status = _connectivity_stabilizer.update(observation)
        next_gateway_reachable = next_status.effective.gateway_reachable
        if next_gateway_reachable != _gateway_reachable:
            logger.info(
                "gateway_reachable_changed",
                was=_gateway_reachable,
                now=next_gateway_reachable,
                gateway_url=_gateway_url,
                registry_url=_registry_url,
            )
        _gateway_reachable = next_gateway_reachable
        _connectivity_status = next_status
        _gateway_committed_generation = generation
        if _connectivity_observer is not None:
            try:
                await _connectivity_observer(next_status.effective)
            except Exception:
                logger.warning(
                    "connectivity_observer_failed",
                    exc_info=True,
                )
    return _gateway_reachable is True


def _connectivity_failure_reason(exc: Exception) -> str:
    """Compatibility wrapper for callers/tests using the former private helper."""

    return connectivity_failure_reason(exc)


async def refresh_gateway_health(
    *,
    client: httpx2.AsyncClient | None = None,
    include_diagnostics: bool = False,
) -> bool:
    """Run a fresh hosted-connectivity check and update the cached result."""

    if client is not None:
        return await _refresh_gateway_health(
            client,
            include_diagnostics=include_diagnostics,
        )

    async with make_http_client(timeout=GATEWAY_REQUEST_TIMEOUT) as owned_client:
        return await _refresh_gateway_health(
            owned_client,
            include_diagnostics=include_diagnostics,
        )


async def _network_health_loop() -> None:
    """Probe on a cadence, and rebuild this process's egress when it stays down.

    The shape that failed on 2026-09-07: a process that outlives a network
    transition keeps handing its requests to connections the tunnel no longer
    carries, so every probe times out while every freshly started process on the
    same machine reaches the same hosts. The probe client rides the process
    transport (network/http.py) like every other client, so it probes the very
    sockets user traffic uses; when a run of rounds fails, `reset_egress` drops
    that shared pool and the next request — probe or user — opens fresh ones.
    """

    client = make_http_client(timeout=GATEWAY_REQUEST_TIMEOUT)
    try:
        while True:
            try:
                healthy = await refresh_gateway_health(client=client)
                delay = next_connectivity_check_delay(connectivity_status())
                # Inside the try on purpose: a rebuild that raises — a trust
                # store that cannot be assembled, a reset hook that blows up —
                # is a failed round, not the end of connectivity monitoring.
                # This loop is the only thing that notices recovery, and a
                # monitor that dies here reinstates the "restart the app"
                # failure it exists to remove.
                await _account_for_round(healthy)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("connectivity_health_check_failed", exc_info=True)
                # A round that blew up reached no conclusion about the network,
                # so it must not count toward the rebuild decision either way.
                delay = GATEWAY_RETRY_INTERVAL

            await asyncio.sleep(delay)
    finally:
        await client.aclose()


async def _account_for_round(healthy: bool) -> None:
    """Feed one completed round to the recycler; rebuild when it says so.

    A round with no gateway to probe — neither a gateway nor a registry URL is
    configured, which dev mode allows — is not evidence either way. Counting
    it as a failure would rebuild egress on a permanent ~60 s cadence on a
    perfectly healthy machine: every pool dropped and every trust store
    re-read, with no fault to recover from.
    """

    if connectivity_status().observed.gateway_reachable is None:
        return
    if healthy:
        _egress_recycler.record_success()
        return
    # Read before record_failure() zeroes it for the next run: this is the
    # length of the failure run the rebuild is answering.
    failure_run = _egress_recycler.consecutive_failures + 1
    if _egress_recycler.record_failure():
        await _rebuild_egress(consecutive_failures=failure_run)


async def _rebuild_egress(*, consecutive_failures: int) -> None:
    """Drop every pooled connection this process holds.

    The trust context is dropped first, before anything is rebuilt. A run of
    consecutive probe failures means this machine's network world just changed
    — VPN re-handshake, network transition, sleep/wake — and those are the
    same moments an enterprise may rotate its roots or a Group Policy push may
    land. The process transport rebuilds its pool from `ssl_context()` on its
    next request, so ordering reset-then-rebuild is what lets a mid-run
    certificate change reach every client without a restart. Pools that do not
    ride the transport (pydantic-ai-owned MCP clients) subscribe to the same
    reset through `register_egress_reset`.
    """

    logger.warning(
        "rebuilding_egress",
        reason="connectivity_probes_failing",
        consecutive_failures=consecutive_failures,
        gateway_url=_gateway_url,
        registry_url=_registry_url,
    )
    reset_ssl_context()
    await reset_egress("connectivity_probes_failing")


def start_gateway_health_check(
    gateway_url: str | None = None,
    registry_url: str | None = None,
    supabase_url: str | None = None,
    supabase_anon_key: str | None = None,
    internet_probe_url: str | None = DEFAULT_INTERNET_PROBE_URL,
    observer: ConnectivityObserver | None = None,
) -> None:
    """Start the background connectivity loop."""

    global _gateway_check_task, _gateway_url, _registry_url
    global _supabase_url, _supabase_anon_key, _internet_probe_url
    global _connectivity_observer, _gateway_monitor_epoch
    global _gateway_check_generation, _gateway_committed_generation
    if _gateway_check_task is not None and not _gateway_check_task.done():
        return
    _gateway_check_task = None
    _gateway_monitor_epoch += 1
    _gateway_check_generation = 0
    _gateway_committed_generation = 0
    _gateway_url = gateway_url
    _registry_url = registry_url
    _supabase_url = supabase_url
    _supabase_anon_key = supabase_anon_key
    _internet_probe_url = internet_probe_url
    _connectivity_observer = observer
    # A new monitor knows nothing about the previous one's failure run, and its
    # cooldown must not suppress a rebuild this process now needs.
    _egress_recycler.reset()
    logger.info(
        "starting_connectivity_health_check",
        gateway_url=gateway_url,
        registry_url=registry_url,
        supabase_url=supabase_url,
        internet_probe_url=internet_probe_url,
    )
    _gateway_check_task = asyncio.create_task(
        _network_health_loop(),
        name="gateway-health-check",
    )


def stop_gateway_health_check() -> None:
    """Cancel the background connectivity loop and clear cached state."""

    global _gateway_check_generation, _gateway_committed_generation
    global _connectivity_status, _gateway_check_task, _gateway_reachable
    global _gateway_url, _registry_url, _supabase_url
    global _internet_probe_url, _connectivity_observer
    global _gateway_monitor_epoch
    _gateway_monitor_epoch += 1
    if _gateway_check_task is not None:
        _gateway_check_task.cancel()
        _gateway_check_task = None
    _gateway_reachable = None
    _connectivity_status = None
    _connectivity_stabilizer.reset()
    _gateway_url = None
    _registry_url = None
    _supabase_url = None
    _internet_probe_url = DEFAULT_INTERNET_PROBE_URL
    _connectivity_observer = None
    _gateway_check_generation = 0
    _gateway_committed_generation = 0
    _egress_recycler.reset()


def gateway_reachable() -> bool | None:
    return _gateway_reachable


def connectivity_status() -> ConnectivityStatus:
    return _connectivity_status or checking_status()
