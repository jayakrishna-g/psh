"""GlobalMcpService: process-wide pool for global mcp.json servers.

Covers config load/refresh diffing, bounded connects with required-failure
degradation, the never-connected retry in the heal sweep, the streaming
quiet-guard, watch pickup, and idempotent close.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.mcp.global_pool import GlobalMcpService
from local_runtime.schemas.mcp_events import GLOBAL_MCP_SCOPE
from local_runtime.workspace import watch as watch_module


def _watch_ready(
    monkeypatch: pytest.MonkeyPatch, *, processed: bool = True
) -> asyncio.Event:
    """Observe the real child watcher's readiness, including its first resync."""
    ready = asyncio.Event()
    original = watch_module.watch_in_process

    @asynccontextmanager
    async def observed(*args: Any, **kwargs: Any):
        async with original(*args, **kwargs) as messages:
            async def forwarded():
                async for message in messages:
                    if message.get("ready") and not processed:
                        ready.set()
                    yield message
                    if message.get("ready") and processed:
                        ready.set()

            yield forwarded()

    monkeypatch.setattr(watch_module, "watch_in_process", observed)
    return ready


class FakeTool(SimpleNamespace):
    pass


class FakeServer:
    """Refcounted async-context double mirroring pydantic-ai's MCPServer."""

    def __init__(self, *, fail_enters: int = 0, tools: list[str] | None = None) -> None:
        self.enters = 0
        self.exits = 0
        self.transport_inits = 0
        self.running_count = 0
        self.fail_enters = fail_enters
        self.tools = tools or []
        self.enter_gate: asyncio.Event | None = None
        self.entered = asyncio.Event()
        self.client = SimpleNamespace(ping=self._ping)

    async def _ping(self) -> bool:
        return True

    async def list_tools(self) -> list[Any]:
        return [
            FakeTool(name=name, description=None, inputSchema={"type": "object"})
            for name in self.tools
        ]

    async def __aenter__(self) -> FakeServer:
        self.enters += 1
        self.entered.set()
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


def _service(tmp_path: Path, **kwargs: Any) -> GlobalMcpService:
    return GlobalMcpService(config_path=tmp_path / "mcp.json", **kwargs)


def _install_config(
    service: GlobalMcpService,
    servers: dict[str, tuple[FakeServer, dict[str, Any]]],
    *,
    required: set[str] | None = None,
) -> None:
    """Replace config loading with an in-memory server map (mutable between
    calls, so refresh/heal see 'edits')."""

    def fake_load() -> None:
        service._warnings = []
        service._server_instances = {a: s for a, (s, _) in servers.items()}
        service._raw_server_configs = {a: dict(r) for a, (_, r) in servers.items()}
        service._required_aliases = set(required or set())

    service._load_config = fake_load


@pytest.mark.asyncio
async def test_initialize_connects_discovers_and_starts_loops(tmp_path: Path) -> None:
    service = _service(tmp_path)
    a = FakeServer(tools=["alpha_tool"])
    b = FakeServer(tools=["beta_tool"])
    _install_config(service, {"a": (a, {"url": "x"}), "b": (b, {"url": "y"})})

    await service._initialize()
    try:
        assert service.connected_aliases() == {"a", "b"}
        assert {row["name"] for row in service.tool_entries()} == {
            "alpha_tool",
            "beta_tool",
        }
        assert {t.wrapped is a or t.wrapped is b for t in service.get_toolsets()} == {True}
        assert service._watch_loop.is_running
        assert service._health.is_running
    finally:
        await service.close()
    assert not service._health.is_running
    assert a.running_count == 0 and b.running_count == 0


@pytest.mark.asyncio
async def test_required_connect_failure_degrades_to_warning(tmp_path: Path) -> None:
    """A required global server failing must NEVER raise — at process level a
    raise would brick every workspace, not just one."""
    service = _service(tmp_path)
    bad = FakeServer(fail_enters=1)
    _install_config(service, {"req": (bad, {"url": "x"})}, required={"req"})

    await service._initialize()
    try:
        assert service.connected_aliases() == set()
        assert any(
            "Required global MCP server 'req' failed to connect" in w
            for w in service.warnings
        )
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_refresh_reconnects_changed_and_drops_removed(tmp_path: Path) -> None:
    service = _service(tmp_path)
    a = FakeServer(tools=["a_tool"])
    b = FakeServer(tools=["b_tool"])
    servers = {"a": (a, {"url": "x", "headers": {"h": "1"}}), "b": (b, {"url": "y"})}
    _install_config(service, servers)
    await service._initialize()
    try:
        # Header rotation on 'a' (same alias, new raw config) + 'b' removed.
        a2 = FakeServer(tools=["a_tool"])
        servers.clear()
        servers["a"] = (a2, {"url": "x", "headers": {"h": "2"}})

        changed = await service.refresh()

        assert changed is True
        assert service.connected_aliases() == {"a"}
        # the FRESH instance, not the old
        assert [t.wrapped for t in service.get_toolsets()] == [a2]
        assert a.running_count == 0  # old instance fully exited
        assert b.running_count == 0  # removed server disconnected
        assert {row["name"] for row in service.tool_entries()} == {"a_tool"}

        assert await service.refresh() is False  # no-op edit → no change
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_heal_retries_never_connected_servers(tmp_path: Path) -> None:
    """A server whose INITIAL connect failed has no pool entry, so
    check_health alone would never revisit it — the sweep must."""
    service = _service(tmp_path)
    flaky = FakeServer(fail_enters=1, tools=["late_tool"])
    _install_config(service, {"flaky": (flaky, {"url": "x"})})
    await service._initialize()
    try:
        assert service.connected_aliases() == set()

        results = await service.heal(force=True)

        assert results["flaky"] is True
        assert service.connected_aliases() == {"flaky"}
        # Revival triggered tool rediscovery.
        assert {row["name"] for row in service.tool_entries()} == {"late_tool"}
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_unforced_heal_skips_while_streaming(tmp_path: Path) -> None:
    service = _service(tmp_path)
    flaky = FakeServer(fail_enters=1)
    _install_config(service, {"flaky": (flaky, {"url": "x"})})
    await service._initialize()
    try:
        streaming = True
        service.set_streaming_probe(lambda: streaming)

        assert await service.heal() == {}  # quiet-guarded: no retry attempted
        assert service.connected_aliases() == set()

        assert (await service.heal(force=True))["flaky"] is True  # force bypasses

        streaming = False
        assert await service.heal() != {}  # quiet lifted
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_watch_pickup_refreshes_and_fires_callback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """End-to-end: a write to the global mcp.json reaches refresh() through
    the single-file watcher, and the config-changed callback fires with the
    global scope only when something actually changed."""
    fired: list[str] = []
    ready = _watch_ready(monkeypatch)

    async def on_config_changed(scope: str) -> None:
        fired.append(scope)

    service = _service(tmp_path, config_changed_callback=on_config_changed)
    service._watch_loop._debounce_ms = 50  # keep the test fast
    a = FakeServer()
    servers = {"a": (a, {"url": "x"})}
    _install_config(service, servers)
    await service._initialize()
    try:
        await asyncio.wait_for(ready.wait(), 10)
        b = FakeServer()
        servers["b"] = (b, {"url": "y"})
        (tmp_path / "mcp.json").write_text("{}")  # content is faked; the WRITE triggers

        # Both conditions, not just the first. The alias appears when the new
        # server finishes connecting; the callback fires separately, after
        # refresh() finishes reconciling. Waiting only for the alias let the
        # assertion run in the gap between them, which is why this test failed
        # roughly one run in three on an unchanged tree.
        async def _wait_for_b() -> None:
            while "b" not in service.connected_aliases() or not fired:
                await asyncio.sleep(0.02)

        await asyncio.wait_for(_wait_for_b(), timeout=5.0)
        assert fired == [GLOBAL_MCP_SCOPE]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_close_cancels_hung_init_and_is_idempotent(tmp_path: Path) -> None:
    service = _service(tmp_path)
    hung = FakeServer()
    hung.enter_gate = asyncio.Event()  # never released: initialize blocks
    _install_config(service, {"hung": (hung, {"url": "x"})})

    service.start()
    await asyncio.wait_for(hung.entered.wait(), 10)

    await asyncio.wait_for(service.close(), timeout=10.0)
    await service.close()  # idempotent

    assert service._init_task is not None and service._init_task.done()
    assert hung.running_count == 0  # nothing left entered
    assert service.start() is None  # closed service refuses to restart
    assert service._health.is_running is False


@pytest.mark.asyncio
async def test_config_edit_during_init_window_is_reconciled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The watcher arms BEFORE the initial load: an edit landing while the
    initial connects are still in flight queues behind the refresh lock and
    reconciles — pre-fix it was silently lost until the next file touch."""
    service = _service(tmp_path)
    ready = _watch_ready(monkeypatch, processed=False)
    service._watch_loop._debounce_ms = 50
    slow = FakeServer(tools=["slow_tool"])
    slow.enter_gate = asyncio.Event()  # initial connect parked
    servers = {"slow": (slow, {"url": "x"})}
    _install_config(service, servers)

    service.start()
    try:
        await asyncio.wait_for(slow.entered.wait(), 10)
        await asyncio.wait_for(ready.wait(), 10)
        assert service._watch_loop.is_running
        assert not service._init_task.done()
        late = FakeServer(tools=["late_tool"])
        servers["late"] = (late, {"url": "y"})
        (tmp_path / "mcp.json").write_text("{}")
        slow.enter_gate.set()

        async def _wait_late() -> None:
            while "late" not in service.connected_aliases():
                await asyncio.sleep(0.02)

        await asyncio.wait_for(_wait_late(), timeout=5.0)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_heal_rearms_dead_watcher_and_reconciles(tmp_path: Path) -> None:
    """The watcher is the ONLY refresh trigger — if it dies, the sweep must
    resurrect it and reconcile missed edits."""
    service = _service(tmp_path)
    a = FakeServer()
    servers = {"a": (a, {"url": "x"})}
    _install_config(service, servers)
    await service._initialize()
    try:
        await service._watch_loop.stop()  # simulate watcher death
        b = FakeServer()
        servers["b"] = (b, {"url": "y"})  # 'missed' edit while down

        await service.heal()

        assert service._watch_loop.is_running  # re-armed
        assert "b" in service.connected_aliases()  # reconciled
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_never_connected_retry_backs_off_and_stays_quiet(
    tmp_path: Path,
) -> None:
    """Sweep retries of a down server must not re-dial every 60s forever and
    must NOT re-publish failure signals each sweep (each McpServerFailed
    invalidates every workspace's agents); recovery signals exactly once."""
    signals: list[tuple[str, str]] = []

    async def on_connection(scope: str, alias: str, signal: str, error: str) -> None:
        signals.append((alias, signal))

    service = _service(tmp_path, mcp_connection_callback=on_connection)
    down = FakeServer(fail_enters=10, tools=["late_tool"])
    _install_config(service, {"down": (down, {"url": "x"})})
    await service._initialize()
    try:
        # Initial attempt was LOUD: exactly one handshake_error, and it
        # armed the retry backoff (failure #1 -> 60s).
        assert signals.count(("down", "handshake_error")) == 1
        enters_after_init = down.enters

        await service.heal()  # within the backoff window: no dial at all
        assert down.enters == enters_after_init

        # force bypasses backoff; the retry dials but stays QUIET on failure.
        results = await service.heal(force=True)
        assert results["down"] is False
        assert down.enters == enters_after_init + 1
        assert signals.count(("down", "handshake_error")) == 1  # no re-publish

        # Recovery: full connect_requested -> handshake_ok exactly once.
        down.fail_enters = 0
        results = await service.heal(force=True)
        assert results["down"] is True
        assert signals.count(("down", "handshake_ok")) == 1
        assert signals.count(("down", "handshake_error")) == 1
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_stale_connect_warning_clears_on_revival(tmp_path: Path) -> None:
    """A revived server's 'failed to connect' warning must disappear (it was
    shown in every workspace), and sweep retries must not duplicate it."""
    service = _service(tmp_path)
    flaky = FakeServer(fail_enters=3)
    _install_config(service, {"flaky": (flaky, {"url": "x"})})
    await service._initialize()
    try:
        assert sum("flaky" in w for w in service.warnings) == 1
        await service.heal(force=True)  # fails again
        assert sum("flaky" in w for w in service.warnings) == 1  # no duplicate

        flaky.fail_enters = 0
        await service.heal(force=True)  # revives

        assert service.connected_aliases() == {"flaky"}
        assert not any("flaky" in w for w in service.warnings)  # stale gone
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_noop_refresh_with_down_server_reports_no_change(
    tmp_path: Path,
) -> None:
    """While a global server is down, a config write that changes NOTHING
    (e.g. the HTTP PUT rewriting identical content) must not report a change
    (which would invalidate every workspace) and must not re-dial the down
    server ahead of its backoff."""
    fired: list[str] = []

    async def on_config_changed(scope: str) -> None:
        fired.append(scope)

    service = _service(tmp_path, config_changed_callback=on_config_changed)
    down = FakeServer(fail_enters=10)
    up = FakeServer()
    _install_config(service, {"down": (down, {"url": "x"}), "up": (up, {"url": "y"})})
    await service._initialize()
    try:
        dials_before = down.enters

        await service._on_config_change()  # no-op rewrite

        assert fired == []  # no invalidation storm
        assert down.enters == dials_before  # backoff respected
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_heal_rearm_reconcile_respects_streaming_guard(
    tmp_path: Path,
) -> None:
    """A dead watcher is re-armed even while a chat streams, but the config
    reconcile (which can disconnect servers) waits for the quiet guard."""
    service = _service(tmp_path)
    a = FakeServer()
    servers = {"a": (a, {"url": "x"})}
    _install_config(service, servers)
    await service._initialize()
    try:
        streaming = True
        service.set_streaming_probe(lambda: streaming)
        await service._watch_loop.stop()
        servers["b"] = (FakeServer(), {"url": "y"})  # missed edit

        await service.heal()

        assert service._watch_loop.is_running  # re-armed despite streaming
        assert "b" not in service.connected_aliases()  # reconcile deferred

        streaming = False
        await service.heal()
        assert "b" in service.connected_aliases()  # reconciled once quiet
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_connect_bounded_dials_concurrently(tmp_path: Path) -> None:
    """N down/slow servers must cost max(timeout), not N*timeout — the
    connects run under the refresh lock the approval-resume heal waits on."""
    service = _service(tmp_path)
    a, b = FakeServer(), FakeServer()
    a.enter_gate = asyncio.Event()
    b.enter_gate = asyncio.Event()
    _install_config(service, {"a": (a, {"url": "x"}), "b": (b, {"url": "y"})})

    init = asyncio.create_task(service._initialize())
    try:
        await asyncio.wait_for(asyncio.gather(a.entered.wait(), b.entered.wait()), 10)
        # BOTH handshakes are in flight simultaneously.
        assert a.enters == 1 and b.enters == 1
        a.enter_gate.set()
        b.enter_gate.set()
        await asyncio.wait_for(init, timeout=5.0)
        assert service.connected_aliases() == {"a", "b"}
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_forced_heal_gives_the_defaults_pool_the_long_ping_deadline(
    tmp_path: Path,
) -> None:
    """The defaults pool rides this sweep, and used to be pinged on the 3s
    default while the sweep's own pool got 10s.

    It is process-wide, so a busy server missing one short ping on a forced
    sweep tears down transports other chats are mid-call on -- which is the
    reason the constant exists. An unforced sweep keeps 3s: it respects backoff
    and is not about to run on the transport.
    """
    from local_runtime.mcp.lifecycle import MCP_FORCE_PING_TIMEOUT_SECONDS

    service = _service(tmp_path)
    _install_config(service, {})
    await service._initialize()
    calls: list[dict[str, Any]] = []

    class _Rider:
        def __init__(self, name: str) -> None:
            self.name = name

        async def check_health(self, **kwargs: Any) -> dict[str, bool]:
            calls.append({"pool": self.name, **kwargs})
            return {}

        async def close(self) -> None:
            return None

    try:
        service.defaults = _Rider("defaults")

        await service.heal(force=True)
        assert calls == [
            {"pool": "defaults", "force": True, "timeout": MCP_FORCE_PING_TIMEOUT_SECONDS},
        ]

        calls.clear()
        await service.heal(force=False)
        assert calls == [
            {"pool": "defaults", "force": False, "timeout": 3.0},
        ]
    finally:
        await service.close()
