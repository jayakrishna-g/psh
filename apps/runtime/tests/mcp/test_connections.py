"""McpConnections: held connections, ping-based liveness, retries.

The fakes mirror pydantic-ai's refcounted ``MCPToolset``. The last section
pins the registry to a REAL toolset, because a fake that stubs the session
attribute the registry reads is exactly how a broken ping once shipped (every
real ping "failed" without being sent, and every sweep rebuilt every
connection).
"""

from __future__ import annotations

import asyncio
import os
import signal
import sys
import textwrap
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.mcp import connections as connections_module
from local_runtime.mcp.connections import McpConnections


class FakeServer:
    """Refcounted async-context double with a FastMCP-style ``client.ping``."""

    def __init__(self, *, fail_enters: int = 0) -> None:
        self.enters = 0
        self.transport_inits = 0
        self.running_count = 0
        self.fail_enters = fail_enters
        self.ping_ok = True
        self.enter_gate: asyncio.Event | None = None
        self.client = SimpleNamespace(ping=self._ping)

    async def _ping(self) -> bool:
        if not self.ping_ok:
            raise ConnectionError("no answer")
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
            self.ping_ok = True  # a fresh transport answers
        self.running_count += 1
        return self

    async def __aexit__(self, *args: object) -> None:
        self.running_count -= 1

    @property
    def is_running(self) -> bool:
        return self.running_count > 0


def _recording() -> tuple[McpConnections, list[tuple[str, str]]]:
    events: list[tuple[str, str]] = []

    async def on_state(alias: str, state: str, error: str | None) -> None:
        events.append((alias, state))

    return McpConnections(on_state_change=on_state), events


async def _settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


# ── Holding ──────────────────────────────────────────────────────────────────


async def test_connect_holds_one_reference_until_disconnect() -> None:
    pool = McpConnections()
    server = FakeServer()

    await pool.connect("a", server)
    await pool.connect("a", server)  # already live: no second reference

    assert server.running_count == 1
    assert pool.get("a") is server
    assert pool.get("missing") is None
    assert pool.connected_aliases() == {"a"}

    # An agent run re-entering the held server shares the session.
    async with server:
        assert server.transport_inits == 1

    await pool.disconnect("a")
    assert server.running_count == 0
    assert pool.get("a") is None


async def test_close_releases_everything() -> None:
    pool = McpConnections()
    a, b = FakeServer(), FakeServer()
    await pool.connect("a", a)
    await pool.connect("b", b)

    await pool.close()

    assert a.running_count == 0 and b.running_count == 0
    assert pool.connected_aliases() == set()


# ── First connect failing ────────────────────────────────────────────────────


async def test_a_failed_first_connect_is_kept_and_retried() -> None:
    """The old pool dropped a server whose first connect failed, so nothing
    but a config edit ever tried it again."""
    pool, events = _recording()
    server = FakeServer(fail_enters=1)

    with pytest.raises(RuntimeError, match="enter boom"):
        await pool.connect("a", server)

    assert pool.get("a") is None
    assert pool.failed_aliases() == {"a"} and pool.dead_aliases() == {"a"}
    assert "enter boom" in (pool.last_error("a") or "")

    assert await pool.check_health() == {"a": False}  # within backoff: no dial
    assert server.enters == 1

    assert await pool.check_health(force=True) == {"a": True}
    await _settle()
    assert pool.get("a") is server
    assert pool.failed_aliases() == set()
    # Recovery announces itself as a normal connect.
    assert events == [("a", "reconnecting"), ("a", "reconnected")]


async def test_retries_of_a_never_connected_server_stay_quiet() -> None:
    """The first attempt already reported the failure; repeating it every
    sweep would re-fire it to every listener."""
    pool, events = _recording()
    server = FakeServer(fail_enters=3)
    with pytest.raises(RuntimeError):
        await pool.connect("a", server)

    for _ in range(2):
        assert await pool.check_health(force=True) == {"a": False}
    await _settle()

    assert server.enters == 3
    assert events == []
    await pool.close()


async def test_retry_backoff_grows_after_each_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1000.0]
    monkeypatch.setattr(connections_module.time, "monotonic", lambda: now[0])
    pool = McpConnections()
    server = FakeServer(fail_enters=5)
    with pytest.raises(RuntimeError):
        await pool.connect("a", server)

    now[0] += 59
    await pool.check_health()
    assert server.enters == 1  # first retry waits 60s
    now[0] += 1
    await pool.check_health()
    assert server.enters == 2
    now[0] += 119
    await pool.check_health()
    assert server.enters == 2  # then 120s
    now[0] += 1
    await pool.check_health()
    assert server.enters == 3
    await pool.close()


async def test_a_cancelled_connect_is_recorded_for_retry() -> None:
    pool = McpConnections()
    server = FakeServer()
    server.enter_gate = asyncio.Event()

    with pytest.raises(TimeoutError):
        await asyncio.wait_for(pool.connect("a", server), 0.05)

    assert pool.failed_aliases() == {"a"}
    assert "cancelled" in (pool.last_error("a") or "")
    server.enter_gate.set()
    assert await pool.check_health(force=True) == {"a": True}
    await pool.close()


@pytest.mark.parametrize("connects", [True, False])
async def test_a_sweep_leaves_an_in_flight_connect_alone(connects: bool) -> None:
    # The connect's own entry must not look due to a sweep that lands while
    # the connect is still entering. Otherwise the sweep re-enters a server
    # that just connected (releasing the fresh connection), or retries a
    # failed one at once, ignoring the backoff the connect just set.
    pool, events = _recording()
    server = FakeServer(fail_enters=0 if connects else 1)
    server.enter_gate = asyncio.Event()

    connect = asyncio.create_task(pool.connect("a", server))
    await _settle()
    assert pool.dead_aliases() == set()
    sweep = asyncio.create_task(pool.check_health())
    await _settle()
    server.enter_gate.set()
    if connects:
        await connect
    else:
        with pytest.raises(RuntimeError):
            await connect
    results = await sweep
    await _settle()

    assert server.enters == 1
    assert events == []
    if connects:
        assert pool.get("a") is server and server.running_count == 1
    else:
        assert pool.failed_aliases() == {"a"} and results.get("a") is not True
    await pool.close()


async def test_connect_replaces_a_dead_entry_with_the_new_server() -> None:
    pool = McpConnections()
    old = FakeServer(fail_enters=1)
    with pytest.raises(RuntimeError):
        await pool.connect("a", old)

    new = FakeServer()
    await pool.connect("a", new)

    assert pool.get("a") is new
    assert pool.failed_aliases() == set()
    await pool.close()


# ── Liveness ─────────────────────────────────────────────────────────────────


async def test_one_missed_ping_is_tolerated_two_are_death() -> None:
    """A stdio server busy with a long tool call answers nothing; tearing it
    down on one miss would kill the in-flight call."""
    pool, events = _recording()
    server = FakeServer()
    await pool.connect("a", server)
    server.ping_ok = False

    assert await pool.check_health(reconnect=False) == {"a": False}
    assert pool.get("a") is server  # one miss: still live

    assert await pool.check_health(reconnect=False) == {"a": False}
    await _settle()
    assert pool.get("a") is None
    assert events == [("a", "lost")]
    await pool.close()


async def test_a_dead_server_is_revived_in_place_on_the_same_sweep() -> None:
    """The SAME object is re-entered, so agents already built on it pick the
    fresh session up without a rebuild."""
    pool, events = _recording()
    server = FakeServer()
    await pool.connect("a", server)
    server.ping_ok = False

    # Force: one miss is death, and the reconnect runs in the same sweep.
    results = await pool.check_health(force=True)
    await _settle()

    assert results == {"a": True}
    assert pool.get("a") is server
    assert server.transport_inits == 2  # the transport really was rebuilt
    assert server.running_count == 1  # and still exactly one reference held
    assert events == [("a", "lost"), ("a", "reconnecting"), ("a", "reconnected")]
    await pool.close()


async def test_reconnect_waits_while_a_run_still_holds_the_server() -> None:
    """Re-entering while a run holds the object would no-op onto the dead
    session and report a false recovery."""
    pool, events = _recording()
    server = FakeServer()
    await pool.connect("a", server)
    await server.__aenter__()  # an in-flight agent run
    server.ping_ok = False

    results = await pool.check_health(force=True)
    await _settle()

    assert results == {"a": False}
    assert pool.get("a") is None
    assert ("a", "reconnect_failed") in events
    assert "another holder" in (pool.last_error("a") or "")

    await server.__aexit__()  # the run ends
    assert await pool.check_health(force=True) == {"a": True}
    assert server.running_count == 1
    await pool.close()


async def test_disconnect_drops_a_dead_entry_from_retries() -> None:
    pool = McpConnections()
    server = FakeServer(fail_enters=1)
    with pytest.raises(RuntimeError):
        await pool.connect("a", server)

    await pool.disconnect("a")

    assert await pool.check_health(force=True) == {}
    assert server.enters == 1


# ── Real servers ─────────────────────────────────────────────────────────────

_SERVER_SOURCE = textwrap.dedent(
    """
    import os
    from fastmcp import FastMCP

    app = FastMCP("connections-test")

    @app.tool
    def pid() -> int:
        return os.getpid()

    app.run(show_banner=False, log_level="error")
    """
)


def _as_int(result: Any) -> int:
    return int(result["result"] if isinstance(result, dict) else result)


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _toolset_stdio(script: Path) -> Any:
    from fastmcp.client.transports import StdioTransport
    from local_runtime.mcp.toolset import runtime_mcp_toolset

    # keep_alive=False: the child's lifetime is the held reference.
    return runtime_mcp_toolset(
        StdioTransport(command=sys.executable, args=[str(script)], keep_alive=False),
        id="srv",
    )


@pytest.fixture
def server_script(tmp_path: Path) -> Path:
    script = tmp_path / "pid_server.py"
    script.write_text(_SERVER_SOURCE, encoding="utf-8")
    return script


async def test_real_server_survives_sweeps_and_revives_after_its_child_dies(
    server_script: Path,
) -> None:
    server = _toolset_stdio(server_script)
    pool, events = _recording()
    try:
        await asyncio.wait_for(pool.connect("srv", server), 30)
        pid = _as_int(await server.direct_call_tool("pid", {}))

        # Healthy sweeps keep the same connection (the old broken-ping bug
        # declared it dead on the second sweep).
        for _ in range(2):
            assert await pool.check_health(reconnect=False) == {"srv": True}

        # A SIGKILLed child leaves its session looking connected; only the
        # ping notices — two unforced misses, then a same-sweep reconnect.
        os.kill(pid, signal.SIGKILL)
        await asyncio.sleep(0.5)
        assert await pool.check_health() == {"srv": False}
        assert await pool.check_health() == {"srv": True}
        await _settle()

        assert pool.get("srv") is server  # revived in place
        new_pid = _as_int(await server.direct_call_tool("pid", {}))
        assert new_pid != pid
        assert events == [("srv", "lost"), ("srv", "reconnecting"), ("srv", "reconnected")]
    finally:
        await pool.close()
    await asyncio.sleep(0.5)
    assert not _alive(new_pid), "releasing the server must stop its child"


async def test_a_session_cancellation_reaching_a_ping_is_a_failed_ping() -> None:
    # FastMCP re-raises a cancelled session task's CancelledError into the
    # pending request; it must not escape the health sweep.
    async def cancelled_ping() -> bool:
        raise asyncio.CancelledError

    server = SimpleNamespace(client=SimpleNamespace(ping=cancelled_ping))
    assert await connections_module.ping_server(server, 1) is False


async def test_cancelling_a_ping_still_cancels_its_caller() -> None:
    started = asyncio.Event()

    async def hanging_ping() -> bool:
        started.set()
        await asyncio.sleep(10)
        return True

    server = SimpleNamespace(client=SimpleNamespace(ping=hanging_ping))
    task = asyncio.create_task(connections_module.ping_server(server, 30))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
