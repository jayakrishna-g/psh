from __future__ import annotations

import asyncio
import socket
from collections.abc import Awaitable, Callable

import httpx2
import local_runtime.gateway.health as gateway_health
import local_runtime.network.egress as egress_module
import pytest
from local_runtime.network.connectivity import ConnectivityFacts, ConnectivityStabilizer
from local_runtime.network.egress import (
    EgressRecycler,
    clear_egress_resets,
    register_egress_reset,
)


class _Response:
    def __init__(self, status_code: int) -> None:
        self.status_code = status_code


class _FakeClient:
    timeout: float | None = None
    head_calls: list[str] = []
    get_calls: list[str] = []
    get_headers: list[object] = []

    # `**_kwargs` absorbs `transport=`: the real clients ride the process
    # transport, and a fake whose signature does not match the call fails with
    # a TypeError that looks nothing like the thing under test.
    def __init__(self, *, timeout: float, **_kwargs: object) -> None:
        type(self).timeout = timeout

    async def aclose(self) -> None:
        return None

    async def __aenter__(self) -> _FakeClient:
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    async def head(self, url: str) -> _Response:
        type(self).head_calls.append(url)
        return _Response(200)

    async def get(self, url: str, **kwargs: object) -> _Response:
        type(self).get_calls.append(url)
        type(self).get_headers.append(kwargs.get("headers"))
        return _Response(200)


class _StopLoop(Exception):
    """Raised from the patched `asyncio.sleep` to end `_network_health_loop`."""


def _stop_after(rounds: int) -> tuple[Callable[[int], Awaitable[None]], list[int]]:
    """A fake `asyncio.sleep` that records each delay and stops after N rounds."""

    delays: list[int] = []

    async def sleep(delay: int) -> None:
        delays.append(delay)
        if len(delays) == rounds:
            raise _StopLoop

    return sleep, delays


class _DeadClient(_FakeClient):
    """Every probe times out at the deadline — the 2026-09-07 incident shape."""

    instances = 0
    closes = 0

    def __init__(self, *, timeout: float, **_kwargs: object) -> None:
        super().__init__(timeout=timeout)
        type(self).instances += 1

    async def aclose(self) -> None:
        type(self).closes += 1

    async def head(self, _url: str) -> _Response:
        raise httpx2.ConnectTimeout("timed out")

    async def get(self, _url: str, **_kwargs: object) -> _Response:
        raise httpx2.ConnectTimeout("timed out")


class _RecordingLogger:
    """Stand-in for a structlog logger that keeps every event and its fields."""

    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, object]]] = []

    def _record(self, event: str, **kwargs: object) -> None:
        self.events.append((event, kwargs))

    warning = info = debug = _record

    @property
    def names(self) -> list[str]:
        return [event for event, _ in self.events]

    def fields(self, event: str) -> list[dict[str, object]]:
        return [kwargs for name, kwargs in self.events if name == event]


@pytest.fixture(autouse=True)
def _reset_fake_counters() -> None:
    _DeadClient.instances = 0
    _DeadClient.closes = 0

def _configure_health(
    monkeypatch: pytest.MonkeyPatch,
    *,
    observer=None,
    threshold: int = 1,
) -> None:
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
        ConnectivityStabilizer(failure_threshold=threshold),
    )
    monkeypatch.setattr(gateway_health, "_connectivity_observer", observer)
    monkeypatch.setattr(gateway_health, "_gateway_check_generation", 0)
    monkeypatch.setattr(gateway_health, "_gateway_committed_generation", 0)
    monkeypatch.setattr(gateway_health, "_gateway_monitor_epoch", 1)
    monkeypatch.setattr(gateway_health, "has_active_network_interface", lambda: True)


@pytest.mark.asyncio
async def test_gateway_success_skips_public_diagnostic_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _FakeClient.timeout = None
    _FakeClient.head_calls = []
    _FakeClient.get_calls = []
    _FakeClient.get_headers = []
    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _FakeClient)
    _configure_health(monkeypatch)

    reachable = await gateway_health.refresh_gateway_health()

    assert reachable is True
    assert _FakeClient.timeout == 3.0
    assert _FakeClient.head_calls == ["https://gateway.test/health"]
    assert _FakeClient.get_calls == ["https://auth.test/auth/v1/health"]
    # Supabase's gateway only answers requests that carry the project's anon key.
    assert _FakeClient.get_headers == [{"apikey": "anon-key"}]
    status = gateway_health.connectivity_status()
    assert status.observed.internet_reachable is None
    assert status.effective.auth_reachable is True
    assert status.effective.gateway_reachable is True


@pytest.mark.asyncio
async def test_gateway_failure_runs_public_diagnostic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class GatewayUnavailableClient(_FakeClient):
        head_calls: list[str] = []
        get_calls: list[str] = []

        async def head(self, url: str) -> _Response:
            type(self).head_calls.append(url)
            if url == "https://gateway.test/health":
                return _Response(503)
            return _Response(200)

        async def get(self, url: str, **_kwargs: object) -> _Response:
            type(self).get_calls.append(url)
            return _Response(200)

    _configure_health(monkeypatch)
    client = GatewayUnavailableClient(timeout=3.0)

    reachable = await gateway_health.refresh_gateway_health(client=client)

    assert reachable is False
    assert GatewayUnavailableClient.head_calls == [
        "https://gateway.test/health",
        "https://public.test/simple/",
    ]
    assert GatewayUnavailableClient.get_calls == ["https://auth.test/auth/v1/health"]
    status = gateway_health.connectivity_status()
    assert status.effective.internet_reachable is True
    assert status.effective.gateway_reachable is False


@pytest.mark.asyncio
async def test_user_recheck_runs_primary_and_diagnostic_probes_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    diagnostics_started = asyncio.Event()

    class UserRecheckClient(_FakeClient):
        async def head(self, url: str) -> _Response:
            if url == "https://gateway.test/health":
                await diagnostics_started.wait()
                return _Response(503)
            diagnostics_started.set()
            return _Response(200)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            await diagnostics_started.wait()
            return _Response(503)

    _configure_health(monkeypatch)

    reachable = await asyncio.wait_for(
        gateway_health.refresh_gateway_health(
            client=UserRecheckClient(timeout=3.0),
            include_diagnostics=True,
        ),
        timeout=0.5,
    )

    assert reachable is False
    status = gateway_health.connectivity_status()
    assert status.observed.internet_reachable is True
    assert status.observed.auth_reachable is False
    assert status.observed.gateway_reachable is False


@pytest.mark.asyncio
async def test_monitor_forwards_each_effective_connectivity_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observations: list[ConnectivityFacts] = []

    class UnreachableClient(_FakeClient):
        async def head(self, _url: str) -> _Response:
            return _Response(503)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            return _Response(503)

    async def observe(facts: ConnectivityFacts) -> None:
        observations.append(facts)

    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", UnreachableClient)
    _configure_health(monkeypatch, observer=observe, threshold=2)

    await gateway_health.refresh_gateway_health()
    await gateway_health.refresh_gateway_health()

    assert len(observations) == 2
    assert observations[0].gateway_reachable is None
    assert observations[1].gateway_reachable is False
    assert observations[1].auth_reachable is False


@pytest.mark.asyncio
async def test_background_loop_reuses_and_closes_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class ReusedClient(_FakeClient):
        instances = 0
        closes = 0
        head_calls = 0
        get_calls = 0

        def __init__(self, *, timeout: float, **_kwargs: object) -> None:
            super().__init__(timeout=timeout)
            type(self).instances += 1

        async def aclose(self) -> None:
            type(self).closes += 1

        async def head(self, _url: str) -> _Response:
            type(self).head_calls += 1
            return _Response(200)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            type(self).get_calls += 1
            return _Response(200)

    sleep, sleep_delays = _stop_after(2)

    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", ReusedClient)
    monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
    _configure_health(monkeypatch)

    with pytest.raises(_StopLoop):
        await gateway_health._network_health_loop()

    # One client for a healthy run, and it is still closed on the way out. The
    # loop owns the lifetime explicitly now rather than through `async with`,
    # because it has to be able to replace the client mid-loop.
    assert ReusedClient.instances == 1
    assert ReusedClient.closes == 1
    assert ReusedClient.head_calls == 2
    assert ReusedClient.get_calls == 2
    assert sleep_delays == [15, 15]


# ── Egress rebuild (2026-09-07 CorpLink incident) ───────────────────────────
#
# The daemon's outbound HTTPS was dead for hours while Chromium and fresh
# PowerShell processes reached the same hosts from the same machines. A process
# that outlives a network transition keeps handing requests to connections the
# tunnel no longer carries, and nothing here ever rebuilt them.


@pytest.mark.asyncio
async def test_a_sustained_outage_resets_egress(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    resets: list[str] = []

    async def drop_pool() -> None:
        resets.append("runtime_transport")

    sleep, rounds = _stop_after(4)

    clear_egress_resets()
    register_egress_reset("runtime_transport", drop_pool)
    try:
        monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _DeadClient)
        monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
        monkeypatch.setattr(
            gateway_health,
            "_egress_recycler",
            EgressRecycler(failure_threshold=3, cooldown_seconds=0.0),
        )
        _configure_health(monkeypatch)

        with pytest.raises(_StopLoop):
            await gateway_health._network_health_loop()
    finally:
        clear_egress_resets()

    # Three failing rounds reach the threshold: one reset. The probe client is
    # thin — its sockets live in the process transport the reset drops — so it
    # is neither rebuilt nor closed until the loop itself winds down.
    assert resets == ["runtime_transport"]
    assert _DeadClient.instances == 1
    assert _DeadClient.closes == 1


@pytest.mark.asyncio
async def test_a_healthy_run_never_rebuilds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Rebuilding costs a fresh TCP and TLS handshake on the next request, and
    # the connections being replaced are demonstrably working.
    class HealthyClient(_FakeClient):
        instances = 0

        def __init__(self, *, timeout: float, **_kwargs: object) -> None:
            super().__init__(timeout=timeout)
            type(self).instances += 1

        async def aclose(self) -> None:
            return None

    sleep, rounds = _stop_after(6)

    resets: list[str] = []

    async def drop_pool() -> None:
        resets.append("runtime_transport")

    clear_egress_resets()
    register_egress_reset("runtime_transport", drop_pool)
    try:
        monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", HealthyClient)
        monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
        monkeypatch.setattr(
            gateway_health,
            "_egress_recycler",
            EgressRecycler(failure_threshold=2, cooldown_seconds=0.0),
        )
        _configure_health(monkeypatch)

        with pytest.raises(_StopLoop):
            await gateway_health._network_health_loop()
    finally:
        clear_egress_resets()

    assert resets == []
    assert HealthyClient.instances == 1


@pytest.mark.asyncio
async def test_a_rebuild_also_drops_the_pools_serving_user_traffic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The connectivity loop notices the failure, but the pool the user actually
    # experiences as "Cairnly cannot reach the server" is the gateway proxy's.
    reset_calls: list[str] = []

    async def drop_proxy_pool() -> None:
        reset_calls.append("gateway_proxy")

    sleep, rounds = _stop_after(2)

    clear_egress_resets()
    register_egress_reset("gateway_proxy", drop_proxy_pool)
    try:
        monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _DeadClient)
        monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
        monkeypatch.setattr(
            gateway_health,
            "_egress_recycler",
            EgressRecycler(failure_threshold=1, cooldown_seconds=0.0),
        )
        _configure_health(monkeypatch)

        with pytest.raises(_StopLoop):
            await gateway_health._network_health_loop()
    finally:
        clear_egress_resets()

    assert reset_calls == ["gateway_proxy", "gateway_proxy"]


@pytest.mark.asyncio
async def test_a_rebuild_refreshes_the_trust_context_before_dropping_pools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A run of consecutive probe failures means this machine's network world
    # changed — which is also when enterprise roots may have changed (GPO
    # push, proxy re-sign rotation). The process transport rebuilds its pool
    # from the cached context on its next request, so the cache must be
    # dropped BEFORE the pools are, or the fresh pool inherits the stale
    # snapshot.
    sequence: list[str] = []

    def counting_reset() -> None:
        sequence.append("reset_ssl_context")

    async def drop_pool() -> None:
        sequence.append("egress_reset")

    sleep, rounds = _stop_after(2)

    clear_egress_resets()
    register_egress_reset("runtime_transport", drop_pool)
    try:
        monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _DeadClient)
        monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
        monkeypatch.setattr(
            gateway_health,
            "_egress_recycler",
            EgressRecycler(failure_threshold=1, cooldown_seconds=0.0),
        )
        monkeypatch.setattr(gateway_health, "reset_ssl_context", counting_reset)
        _configure_health(monkeypatch)

        with pytest.raises(_StopLoop):
            await gateway_health._network_health_loop()
    finally:
        clear_egress_resets()

    # Threshold 1 with zero cooldown and two rounds → one rebuild per round,
    # each reading: drop the cached context, then drop the pools.
    assert sequence == [
        "reset_ssl_context",
        "egress_reset",
        "reset_ssl_context",
        "egress_reset",
    ]


@pytest.mark.asyncio
async def test_a_rebuild_that_raises_does_not_end_the_monitor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The loop is the only thing that notices recovery. A trust store that
    # cannot be assembled, or a reset hook that blows up, must cost one round —
    # not connectivity monitoring for the rest of the process's life.
    def exploding_reset() -> None:
        raise RuntimeError("trust store cannot be assembled")

    sleep, rounds = _stop_after(3)

    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _DeadClient)
    monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
    monkeypatch.setattr(
        gateway_health,
        "_egress_recycler",
        EgressRecycler(failure_threshold=1, cooldown_seconds=0.0),
    )
    monkeypatch.setattr(gateway_health, "reset_ssl_context", exploding_reset)
    _configure_health(monkeypatch)

    # Every round rebuilds and every rebuild raises; the loop keeps probing.
    with pytest.raises(_StopLoop):
        await gateway_health._network_health_loop()

    assert rounds == [3, 3, 3]


@pytest.mark.asyncio
async def test_rebuilding_egress_logs_the_length_of_the_failure_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # record_failure() zeroes the counter as it returns True; the log line
    # that says how long egress was failing must read the count before that.
    logger = _RecordingLogger()

    sleep, rounds = _stop_after(3)

    monkeypatch.setattr(gateway_health, "logger", logger)
    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _DeadClient)
    monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
    monkeypatch.setattr(
        gateway_health,
        "_egress_recycler",
        EgressRecycler(failure_threshold=3, cooldown_seconds=0.0),
    )
    monkeypatch.setattr(gateway_health, "reset_ssl_context", lambda: None)
    _configure_health(monkeypatch)

    with pytest.raises(_StopLoop):
        await gateway_health._network_health_loop()

    assert [entry["consecutive_failures"] for entry in logger.fields("rebuilding_egress")] == [3]


@pytest.mark.asyncio
async def test_an_unprobeable_gateway_is_not_a_failed_round(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # dev mode may run with neither a gateway nor a registry URL. That round
    # has nothing to say about egress; counting it as a failure would rebuild
    # every pool on a ~60 s cadence on a healthy machine, forever.
    resets: list[str] = []

    async def drop_pool() -> None:
        resets.append("runtime_transport")

    sleep, rounds = _stop_after(4)

    clear_egress_resets()
    register_egress_reset("runtime_transport", drop_pool)
    try:
        monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _FakeClient)
        monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)
        monkeypatch.setattr(
            gateway_health,
            "_egress_recycler",
            EgressRecycler(failure_threshold=1, cooldown_seconds=0.0),
        )
        _configure_health(monkeypatch)
        monkeypatch.setattr(gateway_health, "_gateway_url", None)
        monkeypatch.setattr(gateway_health, "_registry_url", None)

        with pytest.raises(_StopLoop):
            await gateway_health._network_health_loop()
    finally:
        clear_egress_resets()

    assert gateway_health.gateway_reachable() is None
    assert resets == []


@pytest.mark.asyncio
async def test_all_probes_timing_out_logs_the_egress_marker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The next support bundle should say this itself, rather than needing
    # someone to reconstruct the process-vs-process contrast by hand.
    logger = _RecordingLogger()

    monkeypatch.setattr(egress_module, "logger", logger)
    _configure_health(monkeypatch)

    await gateway_health._refresh_gateway_health(_DeadClient(timeout=3.0))

    assert "per_process_egress_failure_suspected" in logger.names


@pytest.mark.asyncio
async def test_a_healthy_round_logs_no_egress_marker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logger = _RecordingLogger()

    monkeypatch.setattr(egress_module, "logger", logger)
    _configure_health(monkeypatch)

    await gateway_health._refresh_gateway_health(_FakeClient(timeout=3.0))

    assert "per_process_egress_failure_suspected" not in logger.names


def test_unreachable_gateway_uses_fast_retry_interval() -> None:
    assert gateway_health.next_gateway_check_delay(reachable=True) == 15
    assert gateway_health.next_gateway_check_delay(reachable=False) == 3


@pytest.mark.asyncio
async def test_any_unhealthy_configured_probe_keeps_fast_polling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class AuthUnavailableClient(_FakeClient):
        async def get(self, _url: str, **_kwargs: object) -> _Response:
            return _Response(503)

    _configure_health(monkeypatch)
    await gateway_health.refresh_gateway_health(client=AuthUnavailableClient(timeout=3.0))

    status = gateway_health.connectivity_status()
    assert status.observed.gateway_reachable is True
    assert status.observed.auth_reachable is False
    assert gateway_health.next_connectivity_check_delay(status) == 3


@pytest.mark.asyncio
async def test_primary_targets_healthy_use_normal_polling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_health(monkeypatch)
    await gateway_health.refresh_gateway_health(client=_FakeClient(timeout=3.0))

    assert gateway_health.next_connectivity_check_delay(gateway_health.connectivity_status()) == 15


@pytest.mark.asyncio
async def test_primary_and_diagnostic_probe_groups_each_have_a_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class HangingClient(_FakeClient):
        async def head(self, _url: str) -> _Response:
            await asyncio.sleep(60)
            return _Response(200)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            await asyncio.sleep(60)
            return _Response(200)

    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", HangingClient)
    monkeypatch.setattr(gateway_health, "GATEWAY_REQUEST_TIMEOUT", 0.01)
    _configure_health(monkeypatch)

    assert await gateway_health.refresh_gateway_health() is False
    status = gateway_health.connectivity_status()
    assert status.observed.reasons == {
        "internet_reachable": "timeout",
        "auth_reachable": "timeout",
        "gateway_reachable": "timeout",
    }


@pytest.mark.asyncio
async def test_newer_retry_result_wins_over_slow_scheduled_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_started = asyncio.Event()
    release_first = asyncio.Event()

    class ConcurrentClient(_FakeClient):
        instances = 0

        def __init__(self, *, timeout: float, **_kwargs: object) -> None:
            super().__init__(timeout=timeout)
            type(self).instances += 1
            self.instance = type(self).instances

        async def head(self, _url: str) -> _Response:
            if self.instance == 1:
                first_started.set()
                await release_first.wait()
                return _Response(503)
            return _Response(200)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            if self.instance == 1:
                await release_first.wait()
                return _Response(503)
            return _Response(200)

    ConcurrentClient.instances = 0
    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", ConcurrentClient)
    _configure_health(monkeypatch)

    scheduled = asyncio.create_task(gateway_health.refresh_gateway_health())
    await first_started.wait()
    assert await gateway_health.refresh_gateway_health() is True
    release_first.set()
    await scheduled

    assert gateway_health.gateway_reachable() is True
    assert gateway_health.connectivity_status().effective.auth_reachable is True


@pytest.mark.asyncio
async def test_older_result_cannot_commit_after_a_newer_check_has_started(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_started = asyncio.Event()
    second_started = asyncio.Event()
    release_first = asyncio.Event()
    release_second = asyncio.Event()

    class OrderedClient(_FakeClient):
        instances = 0

        def __init__(self, *, timeout: float, **_kwargs: object) -> None:
            super().__init__(timeout=timeout)
            type(self).instances += 1
            self.instance = type(self).instances

        async def _response(self) -> _Response:
            if self.instance == 1:
                first_started.set()
                await release_first.wait()
                return _Response(503)
            second_started.set()
            await release_second.wait()
            return _Response(200)

        async def head(self, _url: str) -> _Response:
            return await self._response()

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            return await self._response()

    OrderedClient.instances = 0
    _configure_health(monkeypatch)
    older = asyncio.create_task(
        gateway_health.refresh_gateway_health(client=OrderedClient(timeout=3.0))
    )
    await first_started.wait()
    newer = asyncio.create_task(
        gateway_health.refresh_gateway_health(client=OrderedClient(timeout=3.0))
    )
    await second_started.wait()

    release_first.set()
    await older
    assert gateway_health.gateway_reachable() is None
    assert gateway_health.connectivity_status().effective.checked_at is None

    release_second.set()
    await newer
    assert gateway_health.gateway_reachable() is True


@pytest.mark.asyncio
async def test_previous_monitor_epoch_cannot_commit_after_restart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_started = asyncio.Event()
    release_first = asyncio.Event()

    class SlowClient(_FakeClient):
        async def head(self, _url: str) -> _Response:
            first_started.set()
            await release_first.wait()
            return _Response(200)

        async def get(self, _url: str, **_kwargs: object) -> _Response:
            await release_first.wait()
            return _Response(200)

    _configure_health(monkeypatch)
    stale = asyncio.create_task(
        gateway_health.refresh_gateway_health(client=SlowClient(timeout=3.0))
    )
    await first_started.wait()
    monkeypatch.setattr(gateway_health, "_gateway_monitor_epoch", 2)
    release_first.set()
    await stale

    assert gateway_health.gateway_reachable() is None
    assert gateway_health.connectivity_status().effective.checked_at is None


@pytest.mark.asyncio
async def test_gateway_health_requires_exact_success_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class GatewayNotFoundClient(_FakeClient):
        async def head(self, url: str) -> _Response:
            return _Response(404 if url.endswith("/health") else 200)

    _configure_health(monkeypatch)
    reachable = await gateway_health.refresh_gateway_health(
        client=GatewayNotFoundClient(timeout=3.0)
    )

    assert reachable is False
    status = gateway_health.connectivity_status()
    assert status.effective.gateway_reachable is False
    assert status.effective.reasons["gateway_reachable"] == "http_404"


@pytest.mark.asyncio
async def test_configured_gateway_discovery_failure_is_not_left_unknown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def unresolved_gateway() -> None:
        return None

    _configure_health(monkeypatch)
    monkeypatch.setattr(gateway_health, "_gateway_url", None)
    monkeypatch.setattr(gateway_health, "_registry_url", "https://registry.test")
    monkeypatch.setattr(gateway_health, "_resolve_gateway_url", unresolved_gateway)

    reachable = await gateway_health.refresh_gateway_health(client=_FakeClient(timeout=3.0))

    assert reachable is False
    status = gateway_health.connectivity_status()
    assert status.effective.gateway_reachable is False
    assert status.effective.reasons["gateway_reachable"] == "service_discovery_failed"


@pytest.mark.asyncio
async def test_background_loop_recovers_after_unexpected_check_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    actual_refresh = gateway_health.refresh_gateway_health
    refresh_calls = 0

    async def flaky_refresh(*, client=None) -> bool:
        nonlocal refresh_calls
        refresh_calls += 1
        if refresh_calls == 1:
            raise RuntimeError("unexpected probe failure")
        return await actual_refresh(client=client)

    sleep, sleep_delays = _stop_after(2)

    _configure_health(monkeypatch)
    monkeypatch.setattr(gateway_health.httpx2, "AsyncClient", _FakeClient)
    monkeypatch.setattr(gateway_health, "refresh_gateway_health", flaky_refresh)
    monkeypatch.setattr(gateway_health.asyncio, "sleep", sleep)

    with pytest.raises(_StopLoop):
        await gateway_health._network_health_loop()

    assert refresh_calls == 2
    assert sleep_delays == [3, 15]


def test_monitor_can_restart_after_its_previous_task_finished(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeTask:
        def __init__(self, *, finished: bool) -> None:
            self.finished = finished

        def done(self) -> bool:
            return self.finished

        def cancel(self) -> None:
            self.finished = True

    previous = FakeTask(finished=True)
    replacement = FakeTask(finished=False)

    def create_task(coro, *, name: str):
        assert name == "gateway-health-check"
        coro.close()
        return replacement

    monkeypatch.setattr(gateway_health, "_gateway_check_task", previous)
    monkeypatch.setattr(gateway_health, "_gateway_monitor_epoch", 4)
    monkeypatch.setattr(gateway_health.asyncio, "create_task", create_task)

    gateway_health.start_gateway_health_check(gateway_url="https://gateway.test")

    assert gateway_health._gateway_check_task is replacement
    assert gateway_health._gateway_monitor_epoch == 5


def test_windows_socket_forbidden_reason() -> None:
    error = httpx2.ConnectError(
        "[WinError 10013] An attempt was made to access a socket in a way forbidden"
    )
    assert gateway_health._connectivity_failure_reason(error) == "socket_forbidden"


def test_failure_reason_walks_nested_transport_causes() -> None:
    permission_error = PermissionError(13, "socket access denied")
    socket_error = httpx2.ConnectError("connect failed")
    socket_error.__cause__ = permission_error
    assert gateway_health._connectivity_failure_reason(socket_error) == "socket_forbidden"

    dns_error = httpx2.ConnectError("connect failed")
    dns_error.__cause__ = socket.gaierror(-2, "name lookup failed")
    assert gateway_health._connectivity_failure_reason(dns_error) == "dns_failed"

    proxy_error = httpx2.ProxyError("proxy refused connection")
    assert gateway_health._connectivity_failure_reason(proxy_error) == "proxy_failed"


def test_unrelated_permission_message_is_not_a_socket_failure() -> None:
    error = httpx2.ConnectError("Permission denied reading local settings")
    assert gateway_health._connectivity_failure_reason(error) == "connection_failed"


def test_proactor_win32_connect_codes_are_named() -> None:
    # The proactor event loop reports connect failures as Win32 system codes,
    # not the WSA codes a raw winsock call returns, and pairs them with errno 22
    # (EINVAL) which carries no meaning. Observed on a CorpLink host on
    # 2026-09-08, where this classified as the catch-all and the cause was lost.
    for winerror, expected in (
        (1225, "connection_refused"),
        (1231, "network_unreachable"),
        (1232, "host_unreachable"),
    ):
        os_error = OSError(22, "connect failed")
        os_error.winerror = winerror
        wrapped = httpx2.ConnectError("All connection attempts failed")
        wrapped.__cause__ = os_error
        assert gateway_health._connectivity_failure_reason(wrapped) == expected


def test_wsa_connect_codes_are_named() -> None:
    # The same conditions arriving through the winsock code space.
    for winerror, expected in (
        (10061, "connection_refused"),
        (10051, "network_unreachable"),
        (10065, "host_unreachable"),
    ):
        os_error = OSError(22, "connect failed")
        os_error.winerror = winerror
        wrapped = httpx2.ConnectError("All connection attempts failed")
        wrapped.__cause__ = os_error
        assert gateway_health._connectivity_failure_reason(wrapped) == expected


def test_socket_forbidden_still_wins_over_connect_classification() -> None:
    # WSAEACCES is the blocked-by-policy case and has its own desktop copy.
    # It must not be reclassified as an ordinary unreachable host.
    os_error = OSError(13, "socket access forbidden")
    os_error.winerror = 10013
    wrapped = httpx2.ConnectError("All connection attempts failed")
    wrapped.__cause__ = os_error
    assert gateway_health._connectivity_failure_reason(wrapped) == "socket_forbidden"


def test_meaningless_errno_alone_is_not_classified() -> None:
    # errno 22 with no Windows code says nothing; inventing a cause from it
    # would be worse than the honest catch-all.
    os_error = OSError(22, "connect failed")
    wrapped = httpx2.ConnectError("All connection attempts failed")
    wrapped.__cause__ = os_error
    assert gateway_health._connectivity_failure_reason(wrapped) == "connection_failed"
