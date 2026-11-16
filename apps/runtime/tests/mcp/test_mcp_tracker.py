"""1B.1 driver — McpConnectionTracker maps connection signals to facts."""

from __future__ import annotations

import pytest
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.mcp.publisher import McpPublisher
from local_runtime.mcp.tracker import McpConnectionTracker
from local_runtime.schemas.mcp_events import McpServerFailed
from local_runtime.state_machines.mcpconnection.states import McpConnectionState


def _tracker(app: RuntimeEventApp) -> McpConnectionTracker:
    return McpConnectionTracker(publisher=McpPublisher(app))


def _collect(app: RuntimeEventApp) -> list:
    seen: list = []
    app.bus.subscribe_sync(seen.append, domain="mcp")
    return seen


@pytest.mark.asyncio
async def test_connect_then_handshake_ok_publishes_connected() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "connect_requested")
    await tracker.on_signal("ws1", "fs", "handshake_ok")
    assert tracker.state("ws1", "fs") is McpConnectionState.CONNECTED
    assert seen[-1].type == "mcp.server_connected"


@pytest.mark.asyncio
async def test_handshake_error_publishes_failed_with_error() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "connect_requested")
    await tracker.on_signal("ws1", "fs", "handshake_error", error="boom")
    assert tracker.state("ws1", "fs") is McpConnectionState.FAILED
    failed = [e for e in seen if isinstance(e, McpServerFailed)]
    assert failed and failed[-1].error == "boom"


@pytest.mark.asyncio
async def test_scope_key_isolates_servers() -> None:
    app = RuntimeEventApp()
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "connect_requested")
    await tracker.on_signal("ws1", "git", "connect_requested")
    await tracker.on_signal("ws1", "fs", "handshake_ok")
    assert tracker.state("ws1", "fs") is McpConnectionState.CONNECTED
    assert tracker.state("ws1", "git") is McpConnectionState.CONNECTING


@pytest.mark.asyncio
async def test_redundant_signal_is_noop() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "connect_requested")
    await tracker.on_signal("ws1", "fs", "handshake_ok")
    n = len(seen)
    # handshake_ok is invalid from CONNECTED -> no-op, no extra publish.
    await tracker.on_signal("ws1", "fs", "handshake_ok")
    assert tracker.state("ws1", "fs") is McpConnectionState.CONNECTED
    assert len(seen) == n


@pytest.mark.asyncio
async def test_disconnect_publishes_disconnected() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "connect_requested")
    await tracker.on_signal("ws1", "fs", "handshake_ok")
    await tracker.on_signal("ws1", "fs", "disconnect_requested")
    assert tracker.state("ws1", "fs") is McpConnectionState.DISCONNECTED
    assert seen[-1].type == "mcp.server_disconnected"


@pytest.mark.asyncio
async def test_unknown_signal_ignored() -> None:
    app = RuntimeEventApp()
    seen = _collect(app)
    tracker = _tracker(app)
    await tracker.on_signal("ws1", "fs", "bogus")
    assert seen == []


@pytest.mark.asyncio
async def test_repeated_reconnect_failures_publish_failed_once() -> None:
    """A long-down server cycles FAILED->CONNECTING->FAILED on every backoff
    attempt; each publish would carry a fresh sequence (saga dedup can't
    catch it) and re-invalidate agents — for global-scope servers, across
    EVERY workspace. Only the first failure publishes until a recovery."""
    from unittest.mock import MagicMock

    publisher = MagicMock()
    tracker = McpConnectionTracker(publisher=publisher)

    async def fail_cycle() -> None:
        await tracker.on_signal("ws1", "srv", "connect_requested")
        await tracker.on_signal("ws1", "srv", "handshake_error", error="down")

    await fail_cycle()
    assert publisher.server_failed.call_count == 1

    await fail_cycle()  # backoff retry #1
    await fail_cycle()  # backoff retry #2
    assert publisher.server_failed.call_count == 1  # suppressed repeats

    # Recovery publishes connected and re-arms failure publishing.
    await tracker.on_signal("ws1", "srv", "connect_requested")
    await tracker.on_signal("ws1", "srv", "handshake_ok")
    assert publisher.server_connected.call_count == 1

    # A NEW outage after recovery is loud again (CONNECTED -> disconnect ->
    # failed reconnect attempt).
    await tracker.on_signal("ws1", "srv", "disconnect_requested")
    await fail_cycle()
    assert publisher.server_failed.call_count == 2
