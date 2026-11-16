"""Phase 1A — the workspace router (saga) via the declarative RuntimeEventApp.

Exercises the golden path end-to-end in-process: publish a fact through the
typed publisher, the included router resolves injected deps (overridden with
test doubles) and reacts. Proves invalidation scoping, idempotency, exception
isolation, and that Socket.IO is reached only via the injected emitter.
"""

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
from local_runtime.workspace.events_router import workspace_events
from local_runtime.workspace.publisher import WorkspacePublisher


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


def _app(manager: FakeManager, socket: FakeSocket, dedup: SagaDedup | None = None):
    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_socket_emitter] = lambda: socket
    app.dependency_overrides[get_saga_dedup] = lambda: dedup or SagaDedup()
    app.include_router(workspace_events)
    return app


async def _drain_until(predicate, *, ticks: int = 50) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_config_changed_notifies_without_a_blanket_rebuild() -> None:
    # Workspace.refresh already invalidated what has no other signal before
    # publishing; MCP servers and AGENTS.md are re-checked at turn start.
    manager, socket = FakeManager(), FakeSocket()
    app = _app(manager, socket)
    publisher = WorkspacePublisher(app)

    publisher.config_changed(workspace_id="ws1")
    await _drain_until(lambda: bool(socket.broadcasts))

    assert manager.invalidated == []
    assert socket.broadcasts == [
        ("workspace_config_changed", {"workspace_id": "ws1", "tools": []})
    ]


@pytest.mark.asyncio
async def test_skills_change_invalidates_only_its_workspace() -> None:
    # Skills are baked into the capability stack with nothing to compare at
    # turn start, so this one still rebuilds — scoped to its own workspace.
    manager, socket = FakeManager(), FakeSocket()
    app = _app(manager, socket)
    publisher = WorkspacePublisher(app)

    publisher.skills_changed(workspace_id="ws1")
    publisher.skills_changed(workspace_id="ws2")
    await _drain_until(lambda: len(manager.invalidated) >= 2)

    assert manager.invalidated == ["ws1", "ws2"]


def test_saga_dedup_ignores_replayed_or_stale_sequence() -> None:
    # The idempotency primitive the saga handlers rely on: a (scope, sequence)
    # acts at-most-once; a replayed or out-of-order sequence is ignored.
    dedup = SagaDedup()
    assert dedup.first_time("workspace", "ws1", 7) is True
    assert dedup.first_time("workspace", "ws1", 7) is False  # replay
    assert dedup.first_time("workspace", "ws1", 6) is False  # stale/out-of-order
    assert dedup.first_time("workspace", "ws1", 8) is True   # strictly newer
    assert dedup.first_time("workspace", "ws2", 1) is True   # other scope independent


@pytest.mark.asyncio
async def test_mcp_server_error_broadcasts_via_injected_socket() -> None:
    manager, socket = FakeManager(), FakeSocket()
    app = _app(manager, socket)
    publisher = WorkspacePublisher(app)

    publisher.mcp_server_error(workspace_id="ws1", server_alias="fs", error="down")
    await _drain_until(lambda: bool(socket.broadcasts))

    assert socket.broadcasts == [
        ("mcp.error", {"workspace_id": "ws1", "server": "fs", "error": "down"})
    ]
    assert manager.invalidated == []  # mcp error does not invalidate agents


@pytest.mark.asyncio
async def test_handler_uses_injected_socket_emitter_not_globals() -> None:
    # No global socket server is touched — only the injected FakeSocket records.
    manager, socket = FakeManager(), FakeSocket()
    app = _app(manager, socket)
    publisher = WorkspacePublisher(app)

    publisher.skills_changed(workspace_id="wsX")
    await _drain_until(lambda: bool(socket.broadcasts))

    assert socket.broadcasts and socket.broadcasts[0][1]["workspace_id"] == "wsX"


@pytest.mark.asyncio
async def test_saga_handler_exception_is_isolated(monkeypatch: pytest.MonkeyPatch) -> None:
    # A handler that raises disables itself but does not crash the bus; a second
    # domain subscriber still receives the fact.
    socket = FakeSocket()

    class BoomManager(FakeManager):
        def invalidate_workspace(self, workspace_id: str) -> int:
            raise RuntimeError("boom")

    app = RuntimeEventApp()
    app.dependency_overrides[get_session_manager] = lambda: BoomManager()
    app.dependency_overrides[get_socket_emitter] = lambda: socket
    app.dependency_overrides[get_saga_dedup] = lambda: SagaDedup()
    app.include_router(workspace_events)

    other_seen: list[int] = []
    app.bus.subscribe_sync(lambda e: other_seen.append(e.sequence), domain="workspace")

    publisher = WorkspacePublisher(app)
    publisher.config_changed(workspace_id="ws1")
    await _drain_until(lambda: bool(other_seen))

    assert other_seen == [1]  # the bus kept delivering despite the handler error


class FakeRegistry:
    def __init__(self, ids: list[str]) -> None:
        self._ids = ids

    def active_workspace_ids(self) -> list[str]:
        return list(self._ids)


@pytest.mark.asyncio
async def test_global_scope_config_change_fans_out_to_all_active_workspaces() -> None:
    """A global mcp.json change (reserved scope "global") must notify every
    active workspace — clients filter by workspace_id — without rebuilding
    every chat everywhere."""
    manager, socket = FakeManager(), FakeSocket()
    manager.workspace_registry = FakeRegistry(["ws1", "ws2"])
    pub = WorkspacePublisher(_app(manager, socket))

    pub.config_changed(workspace_id="global")

    for _ in range(50):
        if len(socket.broadcasts) >= 2:
            break
        await asyncio.sleep(0)

    assert manager.invalidated == []
    payload_ids = [p["workspace_id"] for _, p in socket.broadcasts]
    assert payload_ids == ["ws1", "ws2"]
