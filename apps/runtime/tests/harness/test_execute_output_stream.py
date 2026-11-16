"""Tests for live ``execute_output`` streaming from ``async_execute``.

While a foreground command runs, the backend publishes throttled
``execute_output`` events into the active turn stream so the desktop panel
can render output in near-real-time:

- a **started** event at spawn (``running=True``, empty output),
- **update** events at most every ``_EXEC_OUTPUT_EMIT_INTERVAL_S``,
- a **terminal** event (``running=False`` + exit code) on every exit path.

Events are keyed by ``exec_id`` and always carry the full accumulated output
tail, so consumers can upsert by id and dropped updates self-heal.

A fake turn stream is bound via ``bind_turn_stream`` to capture what the
backend publishes; without a binding every emit is a silent no-op (covered
implicitly by every other backend test).
"""

from __future__ import annotations

import asyncio
import shlex
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

import pytest
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness import backend as backend_mod
from local_runtime.harness.backend import SandboxedLocalBackend


class FakeTurnStream:
    """Collects ``publish`` payloads like a turn stream would."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def publish(self, event: Any) -> None:
        self.events.append(event.payload)


class SlowUpdateTurnStream(FakeTurnStream):
    """Blocks the first non-empty running update until the test releases it."""

    def __init__(self) -> None:
        super().__init__()
        self.update_started = asyncio.Event()
        self.release_update = asyncio.Event()

    async def publish(self, event: Any) -> None:
        payload = event.payload
        if (
            payload.get("type") == "execute_output"
            and payload.get("running") is True
            and payload.get("output")
            and not self.update_started.is_set()
        ):
            self.update_started.set()
            await self.release_update.wait()
        self.events.append(payload)


class BlockedStartTurnStream(FakeTurnStream):
    """Blocks the first execute-output publication, including the start."""

    def __init__(self) -> None:
        super().__init__()
        self.publish_started = asyncio.Event()

    async def publish(self, event: Any) -> None:
        if event.payload.get("type") == "execute_output" and not self.publish_started.is_set():
            self.publish_started.set()
            await asyncio.Event().wait()
        self.events.append(event.payload)


@pytest.fixture
def backend(tmp_path) -> SandboxedLocalBackend:
    return SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
    )


@pytest.fixture
def turn_stream():
    """Bind a fake turn stream for the test and unbind it afterwards."""
    stream = FakeTurnStream()
    token = bind_turn_stream(stream)
    yield stream
    reset_turn_stream(token)


def exec_events(stream: FakeTurnStream) -> list[dict[str, Any]]:
    return [e for e in stream.events if e.get("type") == "execute_output"]


def py(backend: SandboxedLocalBackend, source: str) -> str:
    """A command running ``source`` as a script, the same on every platform."""
    script = Path(backend.root_dir) / f"probe_{uuid.uuid4().hex}.py"
    script.write_text(source, encoding="utf-8")
    argv = [sys.executable, str(script)]
    return subprocess.list2cmdline(argv) if sys.platform == "win32" else shlex.join(argv)


@pytest.mark.asyncio
async def test_console_encoded_child_output_reaches_result_and_terminal_event(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    prefix = "UTF-8: 环境\n"
    first = prefix.encode() + b"\xc4"
    script = (
        "import os,time; "
        f"os.write(1, bytes.fromhex('{first.hex()}')); time.sleep(.1); "
        "os.write(1, bytes.fromhex('e3'))"
    )
    result = await backend.async_execute(f'"{sys.executable}" -c "{script}"', timeout=10)
    await asyncio.sleep(0.05)

    assert result.exit_code == 0
    assert result.output == prefix + "你"
    terminal = [event for event in exec_events(turn_stream) if event["running"] is False]
    assert len(terminal) == 1
    assert terminal[0]["output"] == prefix + "你"


@pytest.mark.asyncio
async def test_event_lifecycle_for_chatty_command(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
) -> None:
    """Started → updates → terminal, all under one exec_id."""
    command = py(backend, "import time\nfor i in (1, 2, 3):\n    print(f'line{i}', flush=True)\n    time.sleep(0.5)\n")
    result = await backend.async_execute(command, timeout=10)
    await asyncio.sleep(0.05)  # Let any trailing emit task land.

    assert result.exit_code == 0
    events = exec_events(turn_stream)
    assert len(events) >= 2, "expected at least started + terminal events"

    # One exec_id for the whole run.
    assert len({e["exec_id"] for e in events}) == 1
    # Command is carried on every event.
    assert all(e["command"] == command for e in events)

    started = events[0]
    assert started["running"] is True
    assert started["exit_code"] is None
    assert started["output"] == ""

    terminal = [e for e in events if e["running"] is False]
    assert len(terminal) == 1, "exactly one terminal event"
    assert terminal[0]["exit_code"] == 0
    assert "line1" in terminal[0]["output"]
    assert "line3" in terminal[0]["output"]


@pytest.mark.asyncio
async def test_slow_running_update_never_blocks_command_completion(
    backend: SandboxedLocalBackend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Backpressure in the UI stream cannot hold command completion hostage."""
    monkeypatch.setattr(backend_mod, "_EXEC_OUTPUT_EMIT_INTERVAL_S", 0.05)
    stream = SlowUpdateTurnStream()
    token = bind_turn_stream(stream)
    task = asyncio.create_task(
        backend.async_execute(
            py(backend, "import time\nprint('first', flush=True)\ntime.sleep(0.15)\nprint('last', flush=True)\n"),
            timeout=5,
        )
    )
    try:
        await asyncio.wait_for(stream.update_started.wait(), timeout=2)
        result = await asyncio.wait_for(task, timeout=1)
        finished_before_release = task.done()
        stream.release_update.set()
        await asyncio.sleep(0.05)
    finally:
        stream.release_update.set()
        if not task.done():
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        reset_turn_stream(token)

    assert finished_before_release, "stream backpressure must not delay the tool result"
    assert result.exit_code == 0
    events = exec_events(stream)
    assert events[-1]["running"] is False
    assert not any(
        event["running"] is True
        for index, event in enumerate(events)
        if any(previous["running"] is False for previous in events[:index])
    )


@pytest.mark.asyncio
async def test_blocked_started_event_does_not_delay_pipe_drain_or_deadline(
    backend: SandboxedLocalBackend,
) -> None:
    """Even the initial panel event is best-effort and off the command path."""
    stream = BlockedStartTurnStream()
    token = bind_turn_stream(stream)
    try:
        command = py(backend, "import sys\nsys.stdout.write('data')\n")
        task = asyncio.create_task(backend.async_execute(command, timeout=5))
        await asyncio.wait_for(stream.publish_started.wait(), timeout=0.5)
        # The blocked publication never holds up the result.
        result = await asyncio.wait_for(task, timeout=5)
    finally:
        reset_turn_stream(token)

    assert result.exit_code == 0
    assert result.output == "data"


@pytest.mark.asyncio
async def test_terminal_event_on_regular_timeout(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
) -> None:
    """The timeout path still emits a terminal event (exit 124)."""
    result = await backend.async_execute(py(backend, "import time\ntime.sleep(30)\n"), timeout=1)
    await asyncio.sleep(0.05)

    assert result.exit_code == 124
    events = exec_events(turn_stream)
    terminal = [e for e in events if e["running"] is False]
    assert len(terminal) == 1
    assert terminal[0]["exit_code"] == 124


@pytest.mark.asyncio
async def test_terminal_event_after_prompt_advisory_and_deadline(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A prompt advisory does not replace the deadline's terminal event."""
    monkeypatch.setattr(backend_mod, "_STALL_THRESHOLD_S", 0.5)
    monkeypatch.setattr(backend_mod, "_STALL_POLL_INTERVAL_S", 0.15)

    result = await backend.async_execute(
        py(backend, "import time\nprint('Continue? (y/n)', flush=True)\ntime.sleep(30)\n"), timeout=2.5,
    )
    await asyncio.sleep(0.05)

    assert result.exit_code == 124
    assert "interactive input" in result.output
    assert "timed out" in result.output
    terminal = [e for e in exec_events(turn_stream) if e["running"] is False]
    assert len(terminal) == 1
    assert terminal[0]["exit_code"] == 124
    assert "(y/n)" in terminal[0]["output"]


@pytest.mark.asyncio
async def test_updates_are_throttled(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A chatty command produces far fewer events than output chunks."""
    # 25 lines over ~1s at a 0.3s throttle ⇒ far fewer than 25 events.
    monkeypatch.setattr(backend_mod, "_EXEC_OUTPUT_EMIT_INTERVAL_S", 0.3)

    result = await backend.async_execute(
        py(backend, "import time\nfor i in range(1, 26):\n    print(f'line{i}', flush=True)\n    time.sleep(0.04)\n"),
        timeout=10,
    )
    await asyncio.sleep(0.05)

    assert result.exit_code == 0
    events = exec_events(turn_stream)
    assert 2 <= len(events) <= 10, f"unexpected event count: {len(events)}"


@pytest.mark.asyncio
async def test_output_tail_is_capped(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Event payloads cap the output tail so the socket stays light."""
    monkeypatch.setattr(backend_mod, "_EXEC_OUTPUT_TAIL_BYTES", 200)

    result = await backend.async_execute(
        py(backend, "for i in range(1, 101):\n    print(f'padding-line-{i}-xxxxxxxxxxxx')\n"),
        timeout=10,
    )
    await asyncio.sleep(0.05)

    assert result.exit_code == 0
    # The tool result itself is NOT capped by the stream tail limit.
    assert "padding-line-1-" in result.output

    events = exec_events(turn_stream)
    assert events, "expected execute_output events"
    for event in events:
        # "…\n" prefix + at most 200 tail chars.
        assert len(event["output"]) <= 202
    terminal = [e for e in events if e["running"] is False][0]
    assert terminal["output"].startswith("…\n")
    # The tail keeps the LAST lines, not the first.
    assert "padding-line-100-" in terminal["output"]
    assert "padding-line-1-" not in terminal["output"]


@pytest.mark.asyncio
async def test_no_events_without_turn_stream(
    backend: SandboxedLocalBackend,
) -> None:
    """Without a bound turn stream, emits are silent no-ops and execution
    is unaffected (direct backend use, tests, subagents)."""
    result = await backend.async_execute(py(backend, "import time\nprint('hello', flush=True)\ntime.sleep(0.6)\n"), timeout=10)
    assert result.exit_code == 0
    assert "hello" in result.output


@pytest.mark.asyncio
async def test_events_carry_tool_call_id_when_bound(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
) -> None:
    """The console toolset wrapper binds the tool-call id; events carry it so
    the client can attach live output to the right tool card."""
    from local_runtime.harness.exec_call_context import (
        bind_exec_tool_call_id,
        reset_exec_tool_call_id,
    )

    token = bind_exec_tool_call_id("call_test_42")
    try:
        result = await backend.async_execute(
            py(backend, "import time\nprint('tagged', flush=True)\ntime.sleep(0.6)\n"), timeout=10,
        )
    finally:
        reset_exec_tool_call_id(token)
    await asyncio.sleep(0.05)

    assert result.exit_code == 0
    events = exec_events(turn_stream)
    assert events
    assert all(e["tool_call_id"] == "call_test_42" for e in events)


@pytest.mark.asyncio
async def test_tool_call_id_null_when_unbound(
    backend: SandboxedLocalBackend,
    turn_stream: FakeTurnStream,
) -> None:
    """Direct backend use (no tool call in flight) emits a null tag."""
    result = await backend.async_execute(
        py(backend, "import time\nprint('untagged', flush=True)\ntime.sleep(0.6)\n"), timeout=10,
    )
    await asyncio.sleep(0.05)

    assert result.exit_code == 0
    events = exec_events(turn_stream)
    assert events
    assert all(e["tool_call_id"] is None for e in events)
