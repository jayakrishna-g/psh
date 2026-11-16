"""Foreground handoff keeps the original process and its chronological output."""

import asyncio
import shlex
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import socketio
import uvicorn
from fastapi import FastAPI
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.sessions import SessionManager
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.managed_shell import ManagedShell
from local_runtime.harness.task_listener import BackgroundTaskListener
from local_runtime.main import RuntimeSocketIOServer
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage
from tests.runtime._deadlines import budget


class Events:
    def __init__(self):
        self.payloads = []

    async def publish(self, event):
        self.payloads.append(event.payload)


async def console(backend, *, include_background=True):
    toolset = HarnessConsoleCapability(
        mode="dangerous-edit", include_background=include_background
    ).get_toolset()
    ctx = RunContext(
        deps=HarnessDeps(backend=backend),
        model=TestModel(),
        usage=RunUsage(),
        tool_call_id="execute-test",
    )
    tools = await toolset.get_tools(ctx)
    return toolset, ctx, tools["execute"]


def command(tmp_path):
    script = tmp_path / "job.py"
    # Written once per test. Tests call this once per shell they start, and a
    # rewrite truncates the file: a shell started a moment earlier could read
    # it empty or half-written, run nothing and exit before the test stopped
    # it (kill_background then reported [False, False, False, True]).
    if script.exists():
        return _job_command(script)
    script.write_text(
        "import os,time\nfrom pathlib import Path\n"
        # One marker file per process: appends to a shared file are not atomic
        # across processes on Windows, so a concurrent start could be lost.
        "Path('starts').mkdir(exist_ok=True); Path('starts', str(os.getpid())).touch()\n"
        "print('before',flush=True)\n"
        "while not Path('release').exists(): time.sleep(.01)\n"
        "Path('completed').touch()\n"
        "print('after',flush=True)\n"
    )
    return _job_command(script)


def _job_command(script):
    args = [sys.executable, str(script)]
    return subprocess.list2cmdline(args) if sys.platform == "win32" else shlex.join(args)


def starts(tmp_path) -> list[str]:
    """PIDs of every process that ran the job script."""
    directory = tmp_path / "starts"
    return sorted(path.name for path in directory.iterdir()) if directory.is_dir() else []


async def wait_until(check):
    async with asyncio.timeout(4):
        while not check():
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_console_deadline_hands_off_without_restarting_or_losing_output(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    toolset, ctx, tool = await console(backend)
    events = Events()
    token = bind_turn_stream(events)
    try:
        result = await toolset.call_tool(
            "execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool
        )
        shells = backend.list_background()
        assert len(shells) == 1, "deadline must retain the running command as a background shell"
        shell = shells[0]
        assert shell.running
        assert backend.background_task_snapshots()[0]["pid"] == shell.pid
        assert getattr(result, "metadata", {}).get("shell_id") == shell.shell_id
        result = result.return_value
        assert shell.shell_id in result
        assert "Command failed" not in result
        assert "before" in result
        assert "before" not in backend.read_background(shell.shell_id).stdout
        assert len(starts(tmp_path)) == 1
        terminal = [
            p for p in events.payloads if p.get("type") == "execute_output" and not p["running"]
        ]
        assert terminal[-1]["shell_id"] == shell.shell_id
        assert terminal[-1]["exit_code"] is None
        (tmp_path / "release").touch()
        await wait_until(lambda: not backend.list_background()[0].running)
        assert backend.background_task_snapshots()[0]["pid"] == shell.pid
        output = backend.read_background(shell.shell_id)
        assert output.exit_code == 0
        assert "after" in output.stdout
        path = Path(output.stdout.rsplit("Full output saved to: ", 1)[1])
        assert path.read_text() == "before\nafter\n"
        assert len(starts(tmp_path)) == 1
    finally:
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
async def test_finished_command_returns_without_waiting_for_the_watchdog_poll(tmp_path, monkeypatch):
    # With a turn bound, the wait also watches for a background hand-off that a
    # finished command never requests; it must not hold the result until the
    # next stall poll. A long poll makes the regression a hang, not a timing.
    monkeypatch.setattr("local_runtime.harness.backend._STALL_POLL_INTERVAL_S", 30.0)
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    toolset, ctx, tool = await console(backend)
    args = [sys.executable, "-c", "print('done')"]
    quick = subprocess.list2cmdline(args) if sys.platform == "win32" else shlex.join(args)
    token = bind_turn_stream(Events())
    try:
        async with asyncio.timeout(10):
            result = await toolset.call_tool("execute", {"command": quick}, ctx, tool)
        assert "Command succeeded" in result
        assert "done" in result
    finally:
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
async def test_execute_description_survives_handoff_and_monitor_wakeup(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, execute_tool = await console(backend)
    wakeups = []

    async def deliver(wakeup):
        wakeups.append(wakeup)
        return True

    listener = BackgroundTaskListener(deliver)
    ctx.deps.chat_id = "described-chat"
    ctx.deps.task_listener = listener
    raw_command = command(tmp_path)
    args = execute_tool.args_validator.validate_python({
        "command": raw_command, "timeout": 1, "description": "Run the regression tests",
    })
    events = Events()
    token = bind_turn_stream(events)
    try:
        result = await toolset.call_tool("execute", args, ctx, execute_tool)
        shell_id = result.metadata["shell_id"]
        snapshot = backend.background_task_snapshots()[0]
        assert snapshot["description"] == "Run the regression tests"
        assert snapshot["command"] == raw_command
        assert events.payloads and all(p["description"] == "Run the regression tests" for p in events.payloads)
        assert listener.listen("described-chat", backend, shell_id)["listening"]
        assert listener.monitor_snapshots("described-chat")[0]["label"] == "Run the regression tests"
        listen_tool = (await toolset.get_tools(ctx))["task_listen"]
        listen_args = listen_tool.args_validator.validate_python({
            "shell_id": shell_id, "description": "Wait for regression results",
        })
        await toolset.call_tool("task_listen", listen_args, ctx, listen_tool)
        assert listener.monitor_snapshots("described-chat")[0]["label"] == "Wait for regression results"
        (tmp_path / "release").touch()
        await wait_until(lambda: not backend.background_task_snapshots()[0]["running"])
        await listener.observe("described-chat", backend, backend.background_task_snapshots())
        assert len(wakeups) == 1
        assert wakeups[0].task_reference["label"] == "Wait for regression results"
        assert len(starts(tmp_path)) == 1
    finally:
        listener.clear()
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
async def test_parallel_execute_descriptions_are_isolated_and_do_not_leak(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    events = Events()
    token = bind_turn_stream(events)

    async def run(raw_command, description, call_id):
        call_ctx = RunContext(deps=ctx.deps, model=TestModel(), usage=RunUsage(), tool_call_id=call_id)
        args = tool.args_validator.validate_python({"command": raw_command, "description": description})
        return await toolset.call_tool("execute", args, call_ctx, tool)

    try:
        await asyncio.gather(run("echo alpha", "Check alpha", "alpha"), run("echo beta", "Check beta", "beta"))
        assert {p["description"] for p in events.payloads if p["tool_call_id"] == "alpha"} == {"Check alpha"}
        assert {p["description"] for p in events.payloads if p["tool_call_id"] == "beta"} == {"Check beta"}
        await run("echo last", "Check last", "last")
        events.payloads.clear()
        await backend.async_execute("echo unnamed")
        assert events.payloads and all(p["description"] is None for p in events.payloads)
    finally:
        reset_turn_stream(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("description", [None, "", "   "])
async def test_foreground_only_execute_accepts_optional_descriptions(tmp_path, description):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend, include_background=False)
    args = tool.args_validator.validate_python({"command": "echo unchanged", "description": description})
    assert "unchanged" in await toolset.call_tool("execute", args, ctx, tool)
    for invalid in ["x" * 201, {"text": "Run tests"}]:
        with pytest.raises(ValueError):
            tool.args_validator.validate_python({"command": "echo unchanged", "description": invalid})


@pytest.mark.asyncio
async def test_small_foreground_command_does_not_leave_an_output_log(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    toolset, ctx, tool = await console(backend)
    result = await toolset.call_tool("execute", {"command": "echo small result"}, ctx, tool)
    assert "small result" in result
    assert list(logs.iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("handoff", [False, True])
async def test_pipe_error_preserves_captured_output_and_actual_exit(tmp_path, monkeypatch, handoff):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    read = asyncio.StreamReader.read
    seen, fail = asyncio.Event(), asyncio.Event()

    async def broken_read(stream, size=-1):
        if seen.is_set():
            await fail.wait()
            raise OSError("controlled pipe read failure")
        data = await read(stream, size)
        if b"before" in data:
            seen.set()
        return data

    monkeypatch.setattr(asyncio.StreamReader, "read", broken_read)
    events = Events()
    token = bind_turn_stream(events)
    pending = asyncio.create_task(toolset.call_tool(
        "execute", {"command": command(tmp_path), "timeout": 30}, ctx, tool,
    ))
    try:
        await asyncio.wait_for(seen.wait(), 4)
        if handoff:
            await wait_until(lambda: bool(events.payloads))
            assert backend.background_foreground(events.payloads[0]["exec_id"])
            await asyncio.wait_for(pending, 2)
        (tmp_path / "release").touch()
        fail.set()
        if handoff:
            await wait_until(lambda: not backend.list_background()[0].running)
            result = backend.read_background(backend.list_background()[0].shell_id)
            assert result.exit_code == 0
            assert "controlled pipe read failure" in result.stdout
        else:
            result = await asyncio.wait_for(pending, 3)
            assert "before" in result
            assert "controlled pipe read failure" in result
            assert "Command failed" not in result
    finally:
        fail.set()
        (tmp_path / "release").touch()
        await asyncio.gather(pending, return_exceptions=True)
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("transferred", [False, True])
@pytest.mark.parametrize("stop_all", [False, True])
async def test_stopping_shells_hands_off_cleanup_and_reports_success(tmp_path, transferred, stop_all, monkeypatch):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    cleanup = threading.Event()
    try:
        for _ in range(4):
            if transferred:
                await toolset.call_tool("execute", {"command": command(tmp_path), "timeout": .05}, ctx, tool)
            else:
                await asyncio.to_thread(backend.execute_background, command(tmp_path))
        # Every shell has to be alive before we stop it, or `all(results)`
        # below is asserting on a race: kill_background reports whether the
        # shell was still running, and one that has not reached its first
        # line yet reports False. The marker files say when all four are up.
        await wait_until(lambda: len(starts(tmp_path)) == 4)
        shells = backend.list_background()
        if stop_all:
            original_stop = ManagedShell._stop_tree

            async def parked_stop(shell):
                await asyncio.to_thread(cleanup.wait, budget(30))
                await original_stop(shell)

            monkeypatch.setattr(ManagedShell, "_stop_tree", parked_stop)
            backend.kill_all_background()
        else:
            results = [backend.kill_background(shell.shell_id) for shell in shells]
            assert all(results)
        if stop_all:
            (tmp_path / "release").touch()
            await wait_until(lambda: not any(shell.running for shell in backend.list_background()))
            assert not (tmp_path / "completed").exists(), "Revocation must stop commands before returning"
            cleanup.set()
            await asyncio.gather(*backend._background_cleanup_tasks)
        await wait_until(lambda: not any(shell.running for shell in backend.list_background()))
    finally:
        cleanup.set()
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_user_can_background_a_running_command_before_deadline(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    events = Events()
    token = bind_turn_stream(events)
    pending = asyncio.create_task(
        toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 30}, ctx, tool)
    )
    try:
        await wait_until(lambda: bool(starts(tmp_path)) and events.payloads)
        started = next(p for p in events.payloads if p.get("type") == "execute_output")
        mover = getattr(backend, "background_foreground", None)
        assert callable(mover), "a live foreground command needs a background control"
        assert mover(started["exec_id"])
        result = await asyncio.wait_for(pending, 2)
        shell = backend.list_background()[0]
        result = result.return_value
        assert shell.running and shell.shell_id in result
        assert not mover(started["exec_id"])
        assert not mover("unknown-execution")
        assert len(starts(tmp_path)) == 1
        assert await asyncio.to_thread(backend.kill_background, shell.shell_id)
        assert not backend.list_background()[0].running
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
async def test_foreground_only_console_still_times_out_and_cannot_be_backgrounded(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend, include_background=False)
    result = await toolset.call_tool(
        "execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool
    )
    assert "exit code 124" in result
    assert backend.list_background() == []


@pytest.mark.asyncio
async def test_synchronous_projection_revoke_stops_transferred_process_before_returning(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    backend.set_scratchpad_input_files([tmp_path / "original-input"])
    toolset, ctx, tool = await console(backend)
    try:
        await toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool)
        backend.set_scratchpad_input_files([tmp_path / "replacement-input"])
        (tmp_path / "release").touch()
        # Projection replacement is synchronous and may run before the loop
        # gets another turn. A scheduled kill must not leave the old child alive.
        time.sleep(0.1)
        assert not (tmp_path / "completed").exists()
    finally:
        await asyncio.sleep(0.25)
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_handoff_keeps_complete_large_log_and_bounds_background_pages(tmp_path, monkeypatch):
    from local_runtime.harness import backend as backend_module

    monkeypatch.setattr(backend_module, "_BACKGROUND_OUTPUT_BUFFER_BYTES", 128)
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    toolset, ctx, tool = await console(backend)
    cmd = command(tmp_path)
    script = tmp_path / "job.py"
    script.write_text(
        script.read_text().replace(
            "print('before',flush=True)", "print('HEAD:' + 'x' * 60000 + ':TAIL',flush=True)"
        )
    )
    try:
        result = await toolset.call_tool("execute", {"command": cmd, "timeout": 1}, ctx, tool)
        shell = backend.list_background()[0]
        result = result.return_value
        assert "HEAD:" in result and ":TAIL" in result
        assert len(result.encode()) < 12500
        first = backend.read_background(shell.shell_id)
        assert first.stdout == "", "Inline output is not replayed through read_output"
        (tmp_path / "release").touch()
        await wait_until(lambda: not backend.list_background()[0].running)
        final = backend.read_background(shell.shell_id)
        path = Path(final.stdout.rsplit("Full output saved to: ", 1)[1])
        assert path.read_text() == "HEAD:" + "x" * 60000 + ":TAIL\nafter\n"
    finally:
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="Closes the captured pipe with a POSIX shell redirect")
async def test_handoff_after_output_closed_still_finalizes_the_log(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    toolset, ctx, tool = await console(backend)
    # The process keeps running after closing the captured pipe, so the drain
    # ends before the deadline hands the command to the background.
    script = "echo before; exec >/dev/null 2>&1; while [ ! -e release ]; do sleep 0.05; done"
    try:
        result = await toolset.call_tool("execute", {"command": script, "timeout": 1}, ctx, tool)
        shell_id = result.metadata["shell_id"]
        shell = backend._bg[shell_id]
        assert shell.drain_task.done()
        assert shell.output._log_file is None, "The transferred log must not stay open"
        (tmp_path / "release").touch()
        await wait_until(lambda: not backend.list_background()[0].running)
        final = backend.read_background(shell_id)
        path = Path(final.stdout.rsplit("Full output saved to: ", 1)[1])
        assert path.read_text() == "before\n"
    finally:
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_revocation_still_stops_shells_when_the_fast_force_stop_fails(tmp_path, monkeypatch):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    # A slow taskkill on Windows can time out; model a force stop that fails.
    monkeypatch.setattr(backend._process_tree, "force_stop", lambda pid, owner=None: None)
    try:
        started = backend.execute_background(command(tmp_path))
        await toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool)
        assert len(backend.list_background()) == 2
        backend.kill_all_background(reason="Scratchpad inputs were withdrawn.")
        await wait_until(lambda: not any(shell.running for shell in backend.list_background()))
        assert {shell.shell_id for shell in backend.list_background()} >= {started.shell_id}
        assert not (tmp_path / "completed").exists()
    finally:
        (tmp_path / "release").touch()
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_refused_handoff_keeps_the_output_and_explains_the_stop(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    pending = asyncio.create_task(
        toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool)
    )
    try:
        await wait_until(lambda: bool(starts(tmp_path)))
        # Background work is revoked while this command is still foreground.
        backend.kill_all_background(reason="Scratchpad inputs were withdrawn.")
        result = await asyncio.wait_for(pending, 5)
        text = getattr(result, "return_value", result)
        assert "before" in text, "What the command printed is kept"
        assert "stopped instead of continuing in the background" in text
        assert "exit code 124" in text
        assert backend.list_background() == []
        (tmp_path / "release").touch()
        await asyncio.sleep(0.3)
        assert not (tmp_path / "completed").exists()
    finally:
        pending.cancel()
        (tmp_path / "release").touch()
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_cancellation_before_handoff_stops_process_and_creates_no_background_shell(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    pending = asyncio.create_task(
        toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 30}, ctx, tool)
    )
    try:
        await wait_until(lambda: bool(starts(tmp_path)))
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert not backend.list_background()
        (tmp_path / "release").touch()
        await asyncio.sleep(0.05)
        assert not (tmp_path / "completed").exists()
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_fast_command_finishes_in_foreground_without_creating_a_background_task(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    result = await toolset.call_tool(
        "execute", {"command": "echo finished", "timeout": 1}, ctx, tool
    )
    # The output under its status line (``command_result``).
    assert result.replace("\r\n", "\n").endswith("):\nfinished\n")
    assert not backend.list_background()


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell inherited-pipe contract")
async def test_handoff_tracks_descendants_after_the_original_shell_exits(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    try:
        result = await toolset.call_tool(
            "execute", {"command": "sleep 30 &", "timeout": 1}, ctx, tool
        )
        shell = backend.list_background()[0]
        assert result.metadata["shell_id"] == shell.shell_id and shell.running
        assert await asyncio.to_thread(backend.kill_background, shell.shell_id)
        assert not backend.list_background()[0].running
    finally:
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_parallel_console_calls_keep_their_own_background_policy(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    allowed, allowed_ctx, allowed_tool = await console(backend)
    denied, denied_ctx, denied_tool = await console(backend, include_background=False)
    cmd = command(tmp_path)
    try:
        # Long enough for both interpreters to start, even on a slow Windows host.
        background_result, timeout_result = await asyncio.gather(
            allowed.call_tool("execute", {"command": cmd, "timeout": 3}, allowed_ctx, allowed_tool),
            denied.call_tool("execute", {"command": cmd, "timeout": 3}, denied_ctx, denied_tool),
        )
        shells = backend.list_background()
        assert len(shells) == 1 and shells[0].running
        assert background_result.metadata["shell_id"] == shells[0].shell_id
        assert "exit code 124" in timeout_result
        assert len(starts(tmp_path)) == 2
    finally:
        await asyncio.to_thread(backend.kill_all_background)


@pytest.mark.asyncio
async def test_cancelling_turn_after_adoption_keeps_background_process_owned(tmp_path):
    class BlockTerminal(Events):
        def __init__(self):
            super().__init__()
            self.terminal_started = asyncio.Event()
            self.terminal_closed = asyncio.Event()

        async def publish(self, event):
            await super().publish(event)
            if event.payload.get("type") == "execute_output" and not event.payload["running"]:
                self.terminal_started.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    self.terminal_closed.set()

    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    toolset, ctx, tool = await console(backend)
    events = BlockTerminal()
    token = bind_turn_stream(events)
    pending = asyncio.create_task(
        toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 1}, ctx, tool)
    )
    try:
        await asyncio.wait_for(events.terminal_started.wait(), 3)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        await asyncio.wait_for(events.terminal_closed.wait(), 0.5)
        shell = backend.list_background()[0]
        assert shell.running
        (tmp_path / "release").touch()
        await wait_until(lambda: not backend.list_background()[0].running)
        assert backend.list_background()[0].exit_code == 0
        assert "after" in backend.read_background(shell.shell_id).stdout
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)


@pytest.mark.asyncio
async def test_authenticated_socket_backgrounds_the_selected_chat_execution(tmp_path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    agent = ChatAgent.__new__(ChatAgent)
    agent.chat_id = "chat"
    agent._backend = backend
    manager = SessionManager.__new__(SessionManager)
    manager.chat_agents = {"chat": agent}
    manager._bg_started_at = {}
    manager._bg_ended_at = {}
    manager._last_bg_sigs = {}
    manager._sent_activity = {}
    manager._task_elicitations = {}
    snapshots = []

    async def emit(chat_id, event, payload):
        snapshots.append((chat_id, event, payload))

    manager._emit_stream_event = emit
    server = RuntimeSocketIOServer(cors_allowed_origins=[])
    server.manager = manager
    server.expected_auth_token = "handoff-test"
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    http = uvicorn.Server(
        uvicorn.Config(server.as_asgi(FastAPI()), log_level="error", lifespan="off")
    )
    serving = asyncio.create_task(http.serve(sockets=[listener]))
    client, denied = socketio.AsyncClient(), socketio.AsyncClient()
    toolset, ctx, tool = await console(backend)
    events = Events()
    token = bind_turn_stream(events)
    pending = asyncio.create_task(
        toolset.call_tool("execute", {"command": command(tmp_path), "timeout": 30}, ctx, tool)
    )
    try:
        await wait_until(
            lambda: http.started and events.payloads and bool(starts(tmp_path))
        )
        with pytest.raises(socketio.exceptions.ConnectionError):
            await denied.connect(url, auth={"token": "wrong"}, transports=["websocket"])
        await client.connect(url, auth={"token": "handoff-test"}, transports=["websocket"])
        exec_id = next(p["exec_id"] for p in events.payloads if p.get("type") == "execute_output")
        assert "background_foreground_task" in server.sio.handlers["/"], (
            "register the foreground handoff control"
        )
        wrong = await client.call(
            "background_foreground_task", {"chat_id": "other", "exec_id": exec_id}
        )
        assert not wrong["backgrounded"]
        assert not pending.done()
        ack = await client.call(
            "background_foreground_task", {"chat_id": "chat", "exec_id": exec_id}
        )
        assert ack["backgrounded"]
        result = await asyncio.wait_for(pending, 2)
        task = snapshots[-1][2]["tasks"][0]
        assert snapshots[-1][:2] == ("chat", "background_tasks")
        assert task["running"] and task["shell_id"] == result.metadata["shell_id"]
        assert task["started_at"] is not None
        repeated = await client.call(
            "background_foreground_task", {"chat_id": "chat", "exec_id": exec_id}
        )
        assert not repeated["backgrounded"]
        from local_runtime.harness.task_listener import BackgroundTaskListener

        manager.task_listener = BackgroundTaskListener(None)
        manager.task_listener.listen("chat", backend, task["shell_id"])
        for malformed in (
            {"chat_id": {"owner": "chat"}, "task_id": task["shell_id"]},
            {"chat_id": "chat", "task_id": [task["shell_id"]]},
            {"chat_id": "chat", "task_id": {"id": task["shell_id"]}},
            {},
            ["chat", task["shell_id"]],
        ):
            ack = await client.call("cancel_task_monitor", malformed, timeout=1)
            assert ack == {"cancelled": False}
            assert manager.task_listener.has_listeners("chat")
        assert await client.call(
            "cancel_task_monitor", {"chat_id": "other", "task_id": task["shell_id"]}
        ) == {"cancelled": False}
        assert manager.task_listener.has_listeners("chat")
        assert await client.call(
            "cancel_task_monitor", {"chat_id": "chat", "task_id": task["shell_id"]}
        ) == {"cancelled": True}
        assert not manager.task_listener.has_listeners("chat")
        assert backend.background_task_snapshots()[0]["running"]
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await asyncio.to_thread(backend.kill_all_background)
        reset_turn_stream(token)
        await client.disconnect()
        await denied.disconnect()
        await server.close()
        http.should_exit = True
        await asyncio.wait_for(serving, 5)
        listener.close()
