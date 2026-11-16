"""Sync callers share the Runtime-owned foreground execution path."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.stream.turn_context import (
    bind_turn_stream,
    current_turn_stream,
    reset_turn_stream,
)
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.shell_results import ExecuteResponse


@pytest.fixture
def backend(tmp_path):
    return SandboxedLocalBackend(
        root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True,
    )


def test_sync_execute_delegates_to_owned_foreground_path(backend, monkeypatch):
    response = ExecuteResponse(output="owned output", exit_code=0, truncated=False)
    execute = AsyncMock(return_value=response)
    monkeypatch.setattr(backend, "async_execute", execute)

    assert backend.execute("echo owned", timeout=7) is response
    execute.assert_awaited_once_with("echo owned", 7)


@pytest.mark.asyncio
async def test_sync_execute_rejects_active_event_loop_before_starting(backend, monkeypatch):
    execute = AsyncMock()
    monkeypatch.setattr(backend, "async_execute", execute)

    with pytest.raises(RuntimeError, match="async_execute"):
        backend.execute("echo must-not-start")
    execute.assert_not_called()


def test_sync_execute_respects_disabled_execution(backend):
    backend._enable_execute = False
    with pytest.raises(RuntimeError, match="disabled"):
        backend.execute("echo disabled")


def test_sync_execute_respects_foreground_timeout_bound(backend):
    result = backend.execute("echo must-not-start", timeout=0)
    assert result.exit_code == 2
    assert "greater than zero" in result.output


def test_sync_execute_can_run_in_a_worker_thread(backend):
    async def run():
        return await asyncio.to_thread(backend.execute, "echo thread-ok")

    result = asyncio.run(run())
    assert result.exit_code == 0
    assert "thread-ok" in result.output


@pytest.mark.asyncio
async def test_sync_worker_does_not_publish_to_inherited_turn_stream(backend):
    owner_loop = asyncio.get_running_loop()
    publications = []

    class StreamProbe:
        async def publish(self, event):
            publications.append((asyncio.get_running_loop(), event))

    stream = StreamProbe()
    token = bind_turn_stream(stream)

    def execute_in_worker():
        assert current_turn_stream() is stream
        try:
            return backend.execute("echo sync-result", timeout=5)
        finally:
            assert current_turn_stream() is stream

    try:
        result = await asyncio.to_thread(execute_in_worker)
        assert result.exit_code == 0
        assert "sync-result" in result.output
        assert publications == [], "sync execution must not publish onto the caller's loop"
        assert current_turn_stream() is stream

        # Suppressing sync events must not disable the normal async UI stream.
        result = await backend.async_execute("echo async-result", timeout=5)
        assert result.exit_code == 0
        assert publications
        assert all(loop is owner_loop for loop, _ in publications)
    finally:
        reset_turn_stream(token)


def test_sync_execute_restores_turn_binding_after_failure(backend, monkeypatch):
    stream = object()
    token = bind_turn_stream(stream)

    async def fail(*args):
        assert current_turn_stream() is None
        raise RuntimeError("injected execution failure")

    monkeypatch.setattr(backend, "async_execute", fail)
    try:
        with pytest.raises(RuntimeError, match="injected execution failure"):
            backend.execute("echo unused")
        assert current_turn_stream() is stream
    finally:
        reset_turn_stream(token)
