"""MCPConnectionPool liveness: death watch, health checks, reconnect/backoff.

The pool's transports (anyio task groups on per-connection lifecycle tasks)
die silently while idle — SSE read timeouts, stdio child exits, laptop sleep.
These tests cover the machinery that notices (death watch + ping), recovers
(reconnect with backoff), and reports (state-change callbacks).

``FakeServer`` mirrors the load-bearing quirk of pydantic-ai's ``MCPServer``:
``__aenter__``/``__aexit__`` are REFCOUNTED, so re-entering a server whose
previous context is still held is a no-op that hands back the same (possibly
dead) session. The pool must stop the old lifecycle before re-entering.
"""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest

from cairnly_sdk.mcp.pool import MCPConnectionPool


class FakeServer:
    """Async-context MCP server double with pydantic-ai's refcounted enter.

    ``transport_inits`` counts REAL transport (re)builds (count 0 -> 1);
    ``enters`` counts all ``__aenter__`` calls including refcounted no-ops.
    """

    def __init__(self, *, fail_enters: int = 0, ping_ok: bool = True) -> None:
        self.enters = 0
        self.exits = 0
        self.transport_inits = 0
        self.running_count = 0
        self.fail_enters = fail_enters
        self.ping_ok = ping_ok
        self.enter_gate: asyncio.Event | None = None
        # An MCPToolset's FastMCP client, which the pool pings.
        self.client = SimpleNamespace(ping=self._ping)

    async def _ping(self) -> bool:
        if not self.ping_ok:
            raise ConnectionResetError("dead transport")
        return True

    async def __aenter__(self) -> FakeServer:
        self.enters += 1
        if self.enter_gate is not None:
            await self.enter_gate.wait()
        if self.fail_enters > 0:
            self.fail_enters -= 1
            raise RuntimeError("enter boom")
        if self.running_count == 0:
            self.transport_inits += 1
        self.running_count += 1
        return self

    async def __aexit__(self, *args: object) -> None:
        self.exits += 1
        self.running_count -= 1

    @property
    def is_running(self) -> bool:
        return self.running_count > 0


def _recording_pool() -> tuple[MCPConnectionPool, list[tuple[str, str]]]:
    events: list[tuple[str, str]] = []

    async def on_state(alias: str, state: str, error: str | None) -> None:
        events.append((alias, state))

    return MCPConnectionPool(on_state_change=on_state), events


async def _drain() -> None:
    """Let done-callbacks and fire-and-forget notify tasks run."""
    for _ in range(8):
        await asyncio.sleep(0)


async def _kill_lifecycle(pool: MCPConnectionPool, alias: str) -> None:
    """Simulate a transport death: the lifecycle task unwinds on its own."""
    pool._entries[alias].task.cancel()
    await _drain()


@pytest.mark.asyncio
async def test_death_watch_marks_connection_dead_and_notifies() -> None:
    """A lifecycle task dying on its own (transport death) must not leave the
    alias listed as connected — the pre-fix pool handed out closed servers
    forever, producing opaque anyio TaskGroup errors on the next run."""
    pool, events = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    assert pool.connected_aliases() == {"srv"}

    await _kill_lifecycle(pool, "srv")

    assert pool.connected_aliases() == set()
    assert pool.dead_aliases() == {"srv"}
    assert pool.get("srv") is None
    assert pool.get_many(["srv"]) == []
    assert ("srv", "lost") in events
    assert server.exits == 1  # the context still exited cleanly


@pytest.mark.asyncio
async def test_deliberate_disconnect_is_not_treated_as_death() -> None:
    pool, events = _recording_pool()
    await pool.connect("srv", FakeServer())

    await pool.disconnect("srv")
    await _drain()

    assert pool.dead_aliases() == set()
    assert events == []  # no 'lost' signal for an intentional stop


@pytest.mark.asyncio
async def test_single_ping_miss_keeps_connection_alive() -> None:
    """One missed ping is routinely a busy server (a stdio server mid-tool-call
    answers nothing); it must not tear down a healthy connection."""
    pool, events = _recording_pool()
    server = FakeServer(ping_ok=False)
    await pool.connect("srv", server)

    results = await pool.check_health(reconnect=False, timeout=0.2)

    assert results == {"srv": False}
    assert pool.connected_aliases() == {"srv"}  # suspect, not dead
    assert events == []

    # And a successful ping resets the miss counter.
    server.ping_ok = True
    await pool.check_health(reconnect=False, timeout=0.2)
    assert pool._entries["srv"].ping_misses == 0


@pytest.mark.asyncio
async def test_repeated_ping_failure_marks_dead() -> None:
    pool, events = _recording_pool()
    server = FakeServer(ping_ok=False)
    await pool.connect("srv", server)

    await pool.check_health(reconnect=False, timeout=0.2)
    results = await pool.check_health(reconnect=False, timeout=0.2)
    await _drain()

    assert results == {"srv": False}
    assert pool.dead_aliases() == {"srv"}
    assert ("srv", "lost") in events


@pytest.mark.asyncio
async def test_reconnect_after_ping_death_reinitialises_transport() -> None:
    """THE production scenario: the transport is silently dead but its
    lifecycle task is still parked holding the context (refcount 1). The
    reconnect must stop that task first — otherwise pydantic-ai's refcounted
    __aenter__ no-ops and 'reconnects' onto the same dead session, leaking
    one lifecycle task per sweep."""
    pool, events = _recording_pool()
    server = FakeServer(ping_ok=False)
    await pool.connect("srv", server)
    old_task = pool._entries["srv"].task
    assert server.transport_inits == 1

    # force=True (the pre-resume heal): one miss is death, reconnect now.
    results = await pool.check_health(force=True, timeout=0.2)
    await _drain()

    assert results == {"srv": True}
    assert pool.connected_aliases() == {"srv"}
    assert server.transport_inits == 2  # the transport REALLY re-initialised
    assert server.running_count == 1  # exactly one live context
    assert old_task.done()  # no leaked parked lifecycle task
    assert ("srv", "lost") in events
    assert ("srv", "reconnecting") in events
    assert ("srv", "reconnected") in events


@pytest.mark.asyncio
async def test_check_health_reconnects_dead_connection() -> None:
    pool, events = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")
    assert pool.dead_aliases() == {"srv"}

    results = await pool.check_health()
    await _drain()

    assert results["srv"] is True
    assert pool.connected_aliases() == {"srv"}
    assert server.transport_inits == 2  # re-entered the SAME server object
    assert ("srv", "reconnecting") in events
    assert ("srv", "reconnected") in events


@pytest.mark.asyncio
async def test_reconnect_backoff_skips_until_deadline_and_force_overrides() -> None:
    pool, events = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")

    server.fail_enters = 1  # the reconnect attempt will fail
    results = await pool.check_health()
    await _drain()
    assert results["srv"] is False
    assert pool.dead_aliases() == {"srv"}
    entry = pool._entries["srv"]
    assert entry.failures == 1
    # First failure arms the base backoff: ~60s out.
    assert 55.0 <= entry.next_retry_at - time.monotonic() <= 60.0
    assert ("srv", "reconnect_failed") in events

    # Within the backoff window, an unforced sweep must NOT retry.
    enters_before = server.enters
    results = await pool.check_health()
    assert results["srv"] is False
    assert server.enters == enters_before

    # force=True (the pre-resume heal) bypasses the backoff and recovers.
    results = await pool.check_health(force=True)
    await _drain()
    assert results["srv"] is True
    assert pool.connected_aliases() == {"srv"}
    assert pool._entries["srv"].failures == 0  # fresh entry: backoff reset


@pytest.mark.asyncio
async def test_reconnect_backoff_is_capped() -> None:
    pool, _ = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")

    pool._entries["srv"].failures = 10
    server.fail_enters = 1
    await pool.check_health(force=True)

    entry = pool._entries["srv"]
    assert entry.failures == 11
    assert 590.0 <= entry.next_retry_at - time.monotonic() <= 600.0


@pytest.mark.asyncio
async def test_failed_replacement_connect_keeps_dead_entry() -> None:
    """connect() over a dead alias that fails must not evaporate the dead
    record — losing it drops the alias out of the heal loop forever."""
    pool, _ = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")

    server.fail_enters = 1
    with pytest.raises(RuntimeError):
        await pool.connect("srv", server)

    assert pool.dead_aliases() == {"srv"}  # still eligible for retries
    results = await pool.check_health(force=True)
    await _drain()
    assert results["srv"] is True


@pytest.mark.asyncio
async def test_disconnect_during_inflight_reconnect_wins() -> None:
    """A disconnect (config refresh removing the server) issued while a
    reconnect handshake is in flight must not be a no-op — the pre-fix window
    let the reconnect re-insert a server the user had just removed."""
    pool, _ = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")
    assert pool.dead_aliases() == {"srv"}

    server.enter_gate = asyncio.Event()  # stall the reconnect handshake
    sweep = asyncio.create_task(pool.check_health(force=True))
    await _drain()  # sweep is now parked inside __aenter__
    disconnect = asyncio.create_task(pool.disconnect("srv"))
    await _drain()
    server.enter_gate.set()
    await asyncio.gather(sweep, disconnect)
    await _drain()

    assert "srv" not in pool._entries  # removed stays removed
    assert server.running_count == 0  # nothing left entered


@pytest.mark.asyncio
async def test_connect_replaces_dead_entry_and_stops_old_lifecycle() -> None:
    pool, _ = _recording_pool()
    old = FakeServer(ping_ok=False)
    await pool.connect("srv", old)
    # Ping-death: the old lifecycle task is still parked holding the context.
    await pool.check_health(reconnect=False, timeout=0.2, force=True)
    await _drain()
    assert pool.dead_aliases() == {"srv"}
    old_task = pool._entries["srv"].task

    fresh = FakeServer()
    await pool.connect("srv", fresh)

    assert pool.connected_aliases() == {"srv"}
    assert pool.get("srv") is fresh
    assert pool.dead_aliases() == set()
    assert old_task.done()  # replacement stopped the parked lifecycle
    assert old.running_count == 0  # the old context was really exited

    await pool.close()
    assert fresh.running_count == 0


class PrefixedServer:
    """A ``.prefixed()`` wrapper: enters and exits the server it wraps, and
    has no ``is_running`` of its own."""

    def __init__(self, wrapped: FakeServer) -> None:
        self.wrapped = wrapped

    async def __aenter__(self) -> PrefixedServer:
        await self.wrapped.__aenter__()
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.wrapped.__aexit__(*args)


@pytest.mark.asyncio
@pytest.mark.parametrize("prefixed", [False, True])
async def test_reconnect_deferred_while_another_holder_pins_the_server(prefixed: bool) -> None:
    """An in-flight agent run holds pydantic-ai's refcount on the pooled
    server object (runs enter the servers as toolsets); stopping the pool's
    lifecycle can't drive the count to zero, so a re-enter would no-op onto
    the same dead session. The pool must report failure and retry later —
    never a false 'reconnected'."""
    pool, events = _recording_pool()
    server = FakeServer(ping_ok=False)
    pooled = PrefixedServer(server) if prefixed else server
    await pool.connect("srv", pooled)

    async with pooled:  # a concurrent agent run enters the same object
        results = await pool.check_health(force=True, timeout=0.2)
        await _drain()

        assert results == {"srv": False}
        assert pool.dead_aliases() == {"srv"}
        assert server.transport_inits == 1  # no fake re-init
        assert ("srv", "reconnect_failed") in events
        assert ("srv", "reconnected") not in events

    # The run ended (refcount back to zero) — now the reconnect is real.
    results = await pool.check_health(force=True)
    await _drain()
    assert results == {"srv": True}
    assert server.transport_inits == 2


@pytest.mark.asyncio
async def test_cancelled_reconnect_keeps_dead_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A user stop cancels the pre-resume heal mid-reconnect. The dead record
    (server object + backoff state) must survive the cancellation, or the
    alias silently drops out of every future sweep until a config edit or
    restart."""
    monkeypatch.setattr(
        "cairnly_sdk.mcp.pool._TEARDOWN_TIMEOUT_SECONDS", 0.05
    )
    pool, _ = _recording_pool()
    server = FakeServer()
    await pool.connect("srv", server)
    await _kill_lifecycle(pool, "srv")
    assert pool.dead_aliases() == {"srv"}

    server.enter_gate = asyncio.Event()  # never released: handshake hangs
    sweep = asyncio.create_task(pool.check_health(force=True))
    await _drain()
    sweep.cancel()
    await asyncio.gather(sweep, return_exceptions=True)
    await _drain()

    assert pool.dead_aliases() == {"srv"}  # still eligible for recovery
    assert server.running_count == 0  # the aborted handshake left nothing entered

    # And the alias actually recovers on the next sweep.
    server.enter_gate = None
    results = await pool.check_health(force=True)
    await _drain()
    assert results == {"srv": True}
    assert pool.connected_aliases() == {"srv"}


@pytest.mark.asyncio
async def test_ping_missing_client_reports_unhealthy() -> None:
    """A server without a FastMCP client (not a pydantic-ai toolset) degrades
    to 'unhealthy', never crashes."""
    pool, _ = _recording_pool()
    server = FakeServer()
    server.client = None
    await pool.connect("srv", server)

    results = await pool.check_health(reconnect=False)

    assert results == {"srv": False}
