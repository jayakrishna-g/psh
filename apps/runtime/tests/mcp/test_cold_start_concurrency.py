"""MCP work overlaps, and racing workspace callers share one build."""

from __future__ import annotations

import asyncio
import sys
import types
from pathlib import Path

import pytest
from local_runtime.mcp.lifecycle import MCPLifecycleManager
from local_runtime.workspace.registry import WorkspaceRegistry


class _FakeTool:
    def __init__(self, name: str) -> None:
        self.name = name
        self.description = "d"
        self.inputSchema = {"type": "object", "properties": {}}


class _FakeServer:
    def __init__(self, alias: str, delay: float = 0) -> None:
        self._alias = alias
        self._delay = delay

    async def list_tools(self) -> list[_FakeTool]:
        await asyncio.sleep(self._delay)
        return [_FakeTool(f"{self._alias}_tool")]


class _FakePool:
    def __init__(self, *, delay: float = 0, fail: set[str] | None = None) -> None:
        self._delay = delay
        self._fail = fail or set()
        self.connected: list[str] = []

    async def connect(self, alias: str, server: object) -> None:
        await asyncio.sleep(self._delay)
        if alias in self._fail:
            raise RuntimeError(f"boom-{alias}")
        self.connected.append(alias)

    def connected_aliases(self) -> list[str]:
        return list(self.connected)

    def get(self, alias: str) -> _FakeServer:
        return _FakeServer(alias)


async def test_connect_all_runs_concurrently() -> None:
    pool = _FakePool()
    manager = MCPLifecycleManager(pool=pool, scope_id="ws")
    entered: asyncio.Queue[str] = asyncio.Queue()
    release = asyncio.Event()

    async def connect(alias: str, _server: object) -> None:
        entered.put_nowait(alias)
        await release.wait()
        pool.connected.append(alias)

    pool.connect = connect
    pending = asyncio.create_task(manager.connect_all({"a": 1, "b": 2, "c": 3}, set()))
    try:
        async with asyncio.timeout(10):
            assert {await entered.get() for _ in range(3)} == {"a", "b", "c"}
        assert not pending.done(), "no connection was released yet"
    finally:
        release.set()
        warnings = list((await pending).values())
    assert warnings == []
    assert sorted(pool.connected) == ["a", "b", "c"]


async def test_connect_all_reports_optional_failures_in_config_order() -> None:
    """A slow failure must still be reported before a fast one that follows it."""
    pool = _FakePool(fail={"slow", "fast"})
    fast_finished = asyncio.Event()

    async def connect(alias: str, server: object) -> None:
        if alias == "slow":
            await fast_finished.wait()
        else:
            fast_finished.set()
        raise RuntimeError(f"boom-{alias}")

    pool.connect = connect
    manager = MCPLifecycleManager(pool=pool, scope_id="ws")

    warnings = list((await asyncio.wait_for(manager.connect_all({"slow": 1, "fast": 2}, set()), 10)).values())

    assert len(warnings) == 2
    assert "'slow'" in warnings[0]
    assert "'fast'" in warnings[1]


async def test_failed_required_server_keeps_healthy_tools_available() -> None:
    pool = _FakePool(delay=0.01, fail={"needed"})
    manager = MCPLifecycleManager(pool=pool, scope_id="ws")

    warnings = list((await manager.connect_all({"needed": 2, "ok": 1}, {"needed"})).values())
    tools, _, discovery_warnings = await manager.discover_all_tools()
    assert {binding.name for binding in tools.values()} == {"ok_tool"}
    assert len(warnings) == 1
    assert "needed" in warnings[0]
    assert not discovery_warnings


async def test_connect_all_bounds_a_hung_server(monkeypatch: pytest.MonkeyPatch) -> None:
    """A server that never completes must not stall the first turn forever."""
    monkeypatch.setattr(
        "local_runtime.mcp.lifecycle.MCP_CONNECT_TIMEOUT_SECONDS", 0.2
    )
    pool = _FakePool()

    async def connect(alias: str, server: object) -> None:
        await asyncio.sleep(30)

    pool.connect = connect
    manager = MCPLifecycleManager(pool=pool, scope_id="ws")

    warnings = list((await asyncio.wait_for(manager.connect_all({"hung": 1}, set()), 10)).values())
    assert "timed out" in warnings[0]


async def test_discover_all_tools_runs_concurrently() -> None:
    pool = _FakePool(delay=0.0)
    pool.connected = ["a", "b", "c"]
    manager = MCPLifecycleManager(pool=pool, scope_id="ws")
    entered: asyncio.Queue[str] = asyncio.Queue()
    release = asyncio.Event()

    class GatedServer(_FakeServer):
        async def list_tools(self) -> list[_FakeTool]:
            entered.put_nowait(self._alias)
            await release.wait()
            return [_FakeTool(f"{self._alias}_tool")]

    servers = {alias: GatedServer(alias) for alias in pool.connected}
    pool.get = servers.__getitem__
    pending = asyncio.create_task(manager.discover_all_tools())
    try:
        async with asyncio.timeout(10):
            assert {await entered.get() for _ in range(3)} == {"a", "b", "c"}
        assert not pending.done(), "no discovery was released yet"
    finally:
        release.set()
        tools, _ui, warnings = await pending
    assert {binding.name for binding in tools.values()} == {"a_tool", "b_tool", "c_tool"}
    assert warnings == []


async def test_registry_builds_once_when_warm_and_turn_race(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Warm-up + first turn must share one build — two would spawn two sets of
    MCP servers only to close one."""
    initialized = 0
    closed = 0
    entered = asyncio.Event()
    release = asyncio.Event()

    class _FakeWorkspace:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def initialize(self) -> None:
            nonlocal initialized
            initialized += 1
            entered.set()
            await release.wait()

        async def close(self) -> None:
            nonlocal closed
            closed += 1

    module = types.ModuleType("local_runtime.workspace.workspace")
    module.Workspace = _FakeWorkspace
    monkeypatch.setitem(sys.modules, "local_runtime.workspace.workspace", module)

    registry = WorkspaceRegistry(auth=None, llm_registry=None)
    kwargs = {
        "workspace_id": "ws1",
        "workspace_root": Path("/tmp/ws"),
        "gateway_url": "http://gw",
    }

    warm = asyncio.create_task(registry.get_or_create(**kwargs))
    turn_entered = asyncio.Event()

    async def request_turn():
        turn_entered.set()
        return await registry.get_or_create(**kwargs)

    turn = None
    try:
        await asyncio.wait_for(entered.wait(), 10)
        turn = asyncio.create_task(request_turn())
        await asyncio.wait_for(turn_entered.wait(), 10)
        assert not turn.done(), "the second caller must wait for the build"
    finally:
        release.set()
        from_warm = await warm
        from_turn = await turn if turn is not None else None

    assert initialized == 1, "workspace built more than once for racing callers"
    assert closed == 0, "a redundant workspace was built and discarded"
    assert from_warm is from_turn


async def test_registry_retries_after_a_failed_build(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _BoomWorkspace:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def initialize(self) -> None:
            raise RuntimeError("mcp down")

    module = types.ModuleType("local_runtime.workspace.workspace")
    module.Workspace = _BoomWorkspace
    monkeypatch.setitem(sys.modules, "local_runtime.workspace.workspace", module)

    registry = WorkspaceRegistry(auth=None, llm_registry=None)
    kwargs = {
        "workspace_id": "ws1",
        "workspace_root": Path("/tmp/ws"),
        "gateway_url": "http://gw",
    }

    with pytest.raises(RuntimeError, match="mcp down"):
        await registry.get_or_create(**kwargs)

    # The in-flight slot must be clear so the next caller retries rather than
    # awaiting a task that already failed.
    assert registry._building == {}


async def test_refresh_bounds_failed_servers_and_keeps_healthy_tools(monkeypatch):
    monkeypatch.setattr('local_runtime.mcp.lifecycle.MCP_CONNECT_TIMEOUT_SECONDS', 0.05)
    pool = _FakePool(delay=0)

    async def connect(alias, server):
        if alias == 'hung':
            await asyncio.sleep(30)
        pool.connected.append(alias)

    pool.connect = connect
    pool.connect_safe = connect
    manager = MCPLifecycleManager(pool=pool, scope_id='ws')
    warnings = list((await asyncio.wait_for(
        manager.connect_new_servers({'hung': 1, 'ok': 2}, {'hung', 'ok'}), 1
    )).values())
    tools, _, _ = await manager.discover_all_tools()
    assert {binding.name for binding in tools.values()} == {'ok_tool'}
    assert len(warnings) == 1
    assert 'hung' in warnings[0]
