"""1B.1 — MCP domain router via the declarative RuntimeEventApp."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import (
    get_saga_dedup,
    get_session_manager,
    get_socket_emitter,
)
from local_runtime.mcp.events_router import mcp_events
from local_runtime.mcp.publisher import McpPublisher


class FakeManager:
    def __init__(self) -> None:
        self.invalidated: list[str] = []

    def invalidate_workspace(self, workspace_id: str) -> int:
        self.invalidated.append(workspace_id)
        return 1


class FakeSocket:
    def __init__(self) -> None:
        self.broadcasts: list[tuple[str, dict]] = []

    async def broadcast(self, event_type: str, payload: dict) -> None:
        self.broadcasts.append((event_type, payload))

    async def emit_to_chat(self, chat_id: str, event_type: str, payload: dict) -> None:
        ...


def _app(manager: FakeManager, socket: FakeSocket) -> RuntimeEventApp:
    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_socket_emitter] = lambda: socket
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(mcp_events)
    return app


async def _drain_until(predicate, *, ticks: int = 50) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_server_failed_notifies_without_invalidating() -> None:
    # Agents re-check their MCP servers at the start of every turn and rebuild
    # only if their own toolset changed; the saga just tells clients.
    manager, socket = FakeManager(), FakeSocket()
    pub = McpPublisher(_app(manager, socket))
    pub.server_failed(workspace_id="ws1", alias="fs", error="down")
    await _drain_until(lambda: bool(socket.broadcasts))
    assert socket.broadcasts and socket.broadcasts[0][0] == "mcp.error"
    assert manager.invalidated == []


@pytest.mark.asyncio
async def test_scope_key_isolates_servers() -> None:
    manager, socket = FakeManager(), FakeSocket()
    app = _app(manager, socket)
    pub = McpPublisher(app)
    e1 = pub.server_failed(workspace_id="ws1", alias="fs", error="x")
    e2 = pub.server_failed(workspace_id="ws1", alias="git", error="y")
    # Two aliases in the same workspace get independent per-scope sequences.
    assert e1.sequence == 1
    assert e2.sequence == 1


@pytest.mark.asyncio
async def test_server_connected_does_not_rebuild_anything() -> None:
    # A reconnect re-enters the same server object, so agents holding it keep
    # working; a newly added server is caught by the turn-start check.
    manager, socket = FakeManager(), FakeSocket()
    pub = McpPublisher(_app(manager, socket))
    pub.server_connected(workspace_id="ws9", alias="fs")
    for _ in range(20):
        await asyncio.sleep(0)
    assert manager.invalidated == []


class FakeRegistry:
    def __init__(self, ids: list[str]) -> None:
        self._ids = ids

    def active_workspace_ids(self) -> list[str]:
        return list(self._ids)


@pytest.mark.asyncio
async def test_global_scope_failure_fans_out_to_all_active_workspaces() -> None:
    """Global-pool facts carry the reserved scope; the saga must emit
    per-workspace payloads for every active workspace (clients filter
    mcp.error by workspace_id, so a literal "global" would be dropped)."""
    manager, socket = FakeManager(), FakeSocket()
    manager.workspace_registry = FakeRegistry(["ws1", "ws2"])
    pub = McpPublisher(_app(manager, socket))

    pub.server_failed(workspace_id="global", alias="fs", error="down")
    await _drain_until(lambda: len(socket.broadcasts) >= 2)

    assert manager.invalidated == []
    payload_ids = [p["workspace_id"] for _, p in socket.broadcasts]
    assert payload_ids == ["ws1", "ws2"]
    assert all(p["server"] == "fs" for _, p in socket.broadcasts)
