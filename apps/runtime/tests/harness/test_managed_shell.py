"""Every command is one managed shell: one process, one drain, one stop path."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path

import psutil
import pytest
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.managed_shell import SYNC_SHELL_LOOP, ManagedShell
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage
from tests.runtime._deadlines import budget


def _command(tmp_path: Path, name: str = "job") -> str:
    """A command that prints, waits for a release file, then prints again."""
    script = tmp_path / f"{name}.py"
    script.write_text(
        "import os,time\nfrom pathlib import Path\n"
        f"with Path('{name}.starts').open('a') as f: f.write(str(os.getpid())+'\\n')\n"
        "print('before',flush=True)\n"
        f"while not Path('{name}.release').exists(): time.sleep(.01)\n"
        f"Path('{name}.completed').touch()\n"
        "print('after',flush=True)\n"
    )
    args = [sys.executable, str(script)]
    return subprocess.list2cmdline(args) if sys.platform == "win32" else shlex.join(args)


async def _console(backend: SandboxedLocalBackend):
    toolset = HarnessConsoleCapability(mode="dangerous-edit", include_background=True).get_toolset()
    ctx = RunContext(
        deps=HarnessDeps(backend=backend), model=TestModel(), usage=RunUsage(), tool_call_id="call"
    )
    return toolset, ctx, await toolset.get_tools(ctx)


async def _until(check, timeout: float = 5) -> None:
    async with asyncio.timeout(budget(timeout)):
        while not check():
            await asyncio.sleep(0.01)


def _running(backend: SandboxedLocalBackend, shell_id: str) -> bool:
    return next(info for info in backend.list_background() if info.shell_id == shell_id).running


@pytest.fixture
async def backend(tmp_path: Path):
    logs = tmp_path / "logs"
    logs.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), execute_output_dir=logs)
    yield backend
    shells = list(backend._bg.values())
    backend.kill_all_background()
    stops = [pending for shell in shells if (pending := shell.request_stop()) is not None]
    await asyncio.wait_for(asyncio.gather(*(
        pending if isinstance(pending, asyncio.Future) else asyncio.wrap_future(pending)
        for pending in stops
    ), *backend._background_cleanup_tasks), budget(10))
    await asyncio.sleep(0)  # deliver transport-close callbacks before the loop closes


@pytest.mark.asyncio
async def test_execute_and_run_in_background_produce_the_same_loop_owned_shell(tmp_path, backend):
    toolset, ctx, tools = await _console(backend)
    loop = asyncio.get_running_loop()
    started = await toolset.call_tool(
        "run_in_background",
        {"command": _command(tmp_path, "server"), "description": "Serve the docs"},
        ctx,
        tools["run_in_background"],
    )
    handed = await toolset.call_tool(
        "execute", {"command": _command(tmp_path, "build"), "timeout": 1}, ctx, tools["execute"]
    )
    server_id = started.split()[3]
    build_id = handed.metadata["shell_id"]
    server, build = backend._bg[server_id], backend._bg[build_id]
    assert type(server) is type(build) is ManagedShell
    # Both live on the Runtime loop; neither needs a helper thread to drain.
    assert server.loop is build.loop is loop
    assert server.description == "Serve the docs"
    assert [t.name for t in threading.enumerate() if t.name.startswith("cairnly-bg_")] == []
    (tmp_path / "server.release").touch()
    (tmp_path / "build.release").touch()
    await _until(lambda: not _running(backend, server_id) and not _running(backend, build_id))
    assert "after" in backend.read_background(server_id).stdout
    assert "after" in backend.read_background(build_id).stdout


@pytest.mark.asyncio
async def test_a_shell_started_by_a_sync_caller_is_stopped_from_async_code(tmp_path, backend):
    handle = await asyncio.to_thread(backend.execute_background, _command(tmp_path))
    shell = backend._bg[handle.shell_id]
    assert shell.loop is SYNC_SHELL_LOOP.loop()
    await _until(lambda: (tmp_path / "job.starts").exists())
    assert await asyncio.wait_for(backend.async_kill_background(handle.shell_id), budget(10))
    # The awaited stop returns only once the tree is gone.
    assert not _running(backend, handle.shell_id)
    (tmp_path / "job.release").touch()
    assert not (tmp_path / "job.completed").exists()
    assert backend.background_task_snapshots()[0]["stopped"] is True


def test_a_plain_thread_waits_for_its_stop_to_finish(tmp_path, backend):
    handle = backend.execute_background(_command(tmp_path))
    deadline = time.monotonic() + 3
    while not (tmp_path / "job.starts").exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert backend.kill_background(handle.shell_id) is True
    assert not _running(backend, handle.shell_id), "a thread caller sees the stop completed"
    assert backend.kill_background(handle.shell_id) is False, "a finished shell is not killed twice"


@pytest.mark.asyncio
async def test_concurrent_stops_share_one_stop_and_report_once(tmp_path, backend, monkeypatch):
    toolset, ctx, tools = await _console(backend)
    result = await toolset.call_tool(
        "execute", {"command": _command(tmp_path), "timeout": 1}, ctx, tools["execute"]
    )
    shell_id = result.metadata["shell_id"]
    calls = []
    original = backend._process_tree.stop_async

    async def counted(process, *, grace_seconds, owner=None):
        calls.append(process.pid)
        await original(process, grace_seconds=grace_seconds, owner=owner)

    monkeypatch.setattr(backend._process_tree, "stop_async", counted)
    outcomes = await asyncio.gather(
        backend.async_kill_background(shell_id),
        backend.async_kill_background(shell_id),
        asyncio.to_thread(backend.kill_background, shell_id),
    )
    assert outcomes[0] is True
    assert calls == [backend._bg[shell_id].pid], "concurrent requests share one tree stop"
    assert not _running(backend, shell_id)
    assert await backend.async_kill_background(shell_id) is False
    assert await backend.async_kill_background("bg_missing") is False


@pytest.mark.asyncio
async def test_failed_background_start_leaves_no_shell_or_log(tmp_path, backend, monkeypatch):
    toolset, ctx, tools = await _console(backend)

    async def broken_spawn(*_args, **_kwargs):
        raise OSError("spawn refused for test")

    monkeypatch.setattr("local_runtime.harness.backend.spawn_shell", broken_spawn)
    result = await toolset.call_tool(
        "run_in_background", {"command": "echo never"}, ctx, tools["run_in_background"]
    )
    assert "spawn refused for test" in result
    assert backend.list_background() == []
    assert list((tmp_path / "logs").iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX detached-session regression")
async def test_stopping_a_background_shell_is_bounded_when_a_descendant_holds_its_pipe(
    tmp_path, backend
):
    python = shlex.quote(sys.executable)
    child = (
        "import subprocess,time; from pathlib import Path; "
        "p=subprocess.Popen(['sleep','3600'], start_new_session=True); "
        "Path('escaped.pid').write_text(str(p.pid)); time.sleep(3600)"
    )
    handle = await backend.async_execute_background(f"{python} -c {shlex.quote(child)}")
    escaped = None
    try:
        pid_file = tmp_path / "escaped.pid"
        await _until(lambda: pid_file.exists() and pid_file.read_text().isdigit())
        escaped = psutil.Process(int(pid_file.read_text()))
        assert await asyncio.wait_for(backend.async_kill_background(handle.shell_id), budget(10))
        assert not _running(backend, handle.shell_id)
    finally:
        if escaped is not None:
            try:
                escaped.kill()
            except psutil.NoSuchProcess:
                pass


@pytest.mark.asyncio
async def test_background_pipe_error_keeps_output_and_real_exit(tmp_path, backend, monkeypatch):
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
    handle = await backend.async_execute_background(_command(tmp_path))
    await asyncio.wait_for(seen.wait(), 4)
    (tmp_path / "job.release").touch()
    fail.set()
    await _until(lambda: not _running(backend, handle.shell_id))
    page = backend.read_background(handle.shell_id)
    assert page.exit_code == 0
    assert "before" in page.stdout
    assert "controlled pipe read failure" in page.stdout


@pytest.mark.asyncio
async def test_revocation_stops_shells_on_every_owner_loop_before_returning(tmp_path, backend, monkeypatch):
    toolset, ctx, tools = await _console(backend)
    on_loop = await toolset.call_tool(
        "execute", {"command": _command(tmp_path, "a"), "timeout": 1}, ctx, tools["execute"]
    )
    on_thread = await asyncio.to_thread(backend.execute_background, _command(tmp_path, "b"))
    await _until(lambda: (tmp_path / "b.starts").exists())
    cleanup = threading.Event()
    original_stop = ManagedShell._stop_tree

    async def parked_stop(shell):
        await asyncio.to_thread(cleanup.wait, budget(30))
        await original_stop(shell)

    monkeypatch.setattr(ManagedShell, "_stop_tree", parked_stop)
    try:
        backend.kill_all_background(reason="Scratchpad inputs were withdrawn.")
        # Async cleanup cannot kill either command yet. A synchronous revocation
        # must already have stopped them before their inputs become available.
        (tmp_path / "a.release").touch()
        (tmp_path / "b.release").touch()
        await _until(lambda: not any(info.running for info in backend.list_background()))
        assert not (tmp_path / "a.completed").exists()
        assert not (tmp_path / "b.completed").exists()
    finally:
        cleanup.set()
        await asyncio.gather(*backend._background_cleanup_tasks)
    for shell_id in (on_loop.metadata["shell_id"], on_thread.shell_id):
        assert "Stopped by the Runtime: Scratchpad inputs were withdrawn." in (
            backend.read_background(shell_id).stdout
        )


@pytest.mark.asyncio
async def test_background_shells_report_their_start_handoff_and_exit(tmp_path, backend):
    changes = []
    backend.on_task_change = lambda: changes.append(time.monotonic())
    toolset, ctx, tools = await _console(backend)

    await toolset.call_tool("execute", {"command": "echo quick"}, ctx, tools["execute"])
    await asyncio.sleep(0.05)
    assert changes == [], "a command that finishes in the foreground is not task state"

    started = await backend.async_execute_background(_command(tmp_path, "server"))
    assert len(changes) == 1, "a new background shell is reported at once"
    handed = await toolset.call_tool(
        "execute", {"command": _command(tmp_path, "build"), "timeout": 1}, ctx, tools["execute"]
    )
    assert len(changes) == 2, "a handoff is reported at once"

    (tmp_path / "server.release").touch()
    await _until(lambda: len(changes) == 3)
    assert not _running(backend, started.shell_id)
    assert await backend.async_kill_background(handed.metadata["shell_id"])
    await _until(lambda: len(changes) == 4)


@pytest.mark.asyncio
async def test_a_failing_task_observer_never_breaks_the_command(tmp_path, backend):
    def broken():
        raise RuntimeError("observer failed")

    backend.on_task_change = broken
    handle = await backend.async_execute_background("echo still-runs")
    await _until(lambda: not _running(backend, handle.shell_id))
    assert "still-runs" in backend.read_background(handle.shell_id).stdout


@pytest.mark.asyncio
async def test_a_sync_loop_shell_reports_its_exit_across_threads(tmp_path, backend):
    threads = []
    # The observer runs on the shell loop's thread (start and exit alike).
    backend.on_task_change = lambda: threads.append(threading.current_thread().name)
    handle = await asyncio.to_thread(backend.execute_background, "echo from-thread")
    await _until(lambda: len(threads) == 2)
    assert threads == ["cairnly-shell-loop", "cairnly-shell-loop"]
    assert not _running(backend, handle.shell_id)


@pytest.mark.asyncio
async def test_a_foreground_spawn_failure_is_a_result_and_leaves_nothing_behind(tmp_path, backend, monkeypatch):
    toolset, ctx, tools = await _console(backend)

    async def broken_spawn(*_args, **_kwargs):
        raise OSError("spawn refused for test")

    monkeypatch.setattr("local_runtime.harness.backend.spawn_shell", broken_spawn)
    result = await toolset.call_tool("execute", {"command": "echo never"}, ctx, tools["execute"])
    assert "spawn refused for test" in result
    assert backend.foreground_snapshots() == []
    assert backend.list_background() == []
    assert list((tmp_path / "logs").iterdir()) == []


class _Events:
    def __init__(self):
        self.payloads = []

    async def publish(self, event):
        self.payloads.append(event.payload)


@pytest.mark.asyncio
@pytest.mark.parametrize("include_background", [True, False])
async def test_live_frames_carry_the_handoff_time_only_while_it_is_pending(tmp_path, backend, include_background):
    from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream

    toolset = HarnessConsoleCapability(mode="dangerous-edit", include_background=include_background).get_toolset()
    ctx = RunContext(deps=HarnessDeps(backend=backend), model=TestModel(), usage=RunUsage(), tool_call_id="frames")
    tool = (await toolset.get_tools(ctx))["execute"]
    events = _Events()
    token = bind_turn_stream(events)
    before = time.time()
    try:
        await toolset.call_tool("execute", {"command": _command(tmp_path), "timeout": 1}, ctx, tool)
    finally:
        reset_turn_stream(token)
        (tmp_path / "job.release").touch()
    frames = [p for p in events.payloads if p.get("type") == "execute_output"]
    running = [p for p in frames if p["running"]]
    assert running and frames[-1]["running"] is False
    if include_background:
        # One absolute time for the whole run; a client counts down locally.
        assert {p["background_at"] for p in running} == {running[0]["background_at"]}
        assert before + 1 <= running[0]["background_at"] <= time.time() + 1
        # The relative form, immune to host clock skew, only ever shrinks.
        remaining = [p["background_in"] for p in running]
        assert all(0 <= value <= 1 for value in remaining)
        assert remaining == sorted(remaining, reverse=True)
    else:
        assert all(p["background_at"] is None and p["background_in"] is None for p in running)
    assert frames[-1]["background_at"] is None and frames[-1]["background_in"] is None


class _RecordingTree:
    """Wraps the platform tree, handing out an owner token per shell."""

    def __init__(self, real, *, own_error=None):
        self._real = real
        self.own_error = own_error
        self.calls: list[tuple] = []
        self._next = 0
        self._owners: dict[str, object] = {}

    def spawn_kwargs(self, *, owned=False):
        self.calls.append(("spawn_kwargs", owned))
        return self._real.spawn_kwargs(owned=owned)

    def own(self, process):
        if self.own_error is not None:
            # Like a failed resume: the platform never handed the process over.
            raise self.own_error
        # The real tree must own it: on Windows the process starts suspended
        # and only ``own`` resumes it.
        real = self._real.own(process)
        self._next += 1
        owner = f"tree-{self._next}"
        self._owners[owner] = real
        self.calls.append(("own", owner))
        return owner

    async def stop_async(self, process, *, grace_seconds, owner=None):
        self.calls.append(("stop", owner))
        await self._real.stop_async(process, grace_seconds=grace_seconds, owner=self._owners.get(owner))

    def force_stop(self, pid, *, owner=None):
        self.calls.append(("force_stop", owner))
        self._real.force_stop(pid, owner=self._owners.get(owner))

    def release(self, owner):
        self.calls.append(("release", owner))
        self._real.release(self._owners.pop(owner, None))


@pytest.mark.asyncio
async def test_every_shell_owns_its_tree_and_every_stop_names_that_owner(tmp_path, backend):
    tree = _RecordingTree(backend._process_tree)
    backend._process_tree = tree
    toolset, ctx, tools = await _console(backend)
    await toolset.call_tool("execute", {"command": "echo quick"}, ctx, tools["execute"])
    handed = await toolset.call_tool(
        "execute", {"command": _command(tmp_path, "a"), "timeout": 1}, ctx, tools["execute"]
    )
    started = await backend.async_execute_background(_command(tmp_path, "b"))
    assert [c for c in tree.calls if c[0] == "spawn_kwargs"] == [("spawn_kwargs", True)] * 3
    assert [c[1] for c in tree.calls if c[0] == "own"] == ["tree-1", "tree-2", "tree-3"]
    await _until(lambda: ("release", "tree-1") in tree.calls)
    assert await backend.async_kill_background(handed.metadata["shell_id"])
    assert ("stop", "tree-2") in tree.calls
    backend.kill_all_background(reason="Scratchpad inputs were withdrawn.")
    assert ("force_stop", "tree-3") in tree.calls
    await _until(lambda: not _running(backend, started.shell_id))
    # Every finished shell lets go of its tree exactly once.
    await _until(lambda: {c[1] for c in tree.calls if c[0] == "release"} == {"tree-1", "tree-2", "tree-3"})
    assert len([c for c in tree.calls if c[0] == "release"]) == 3


@pytest.mark.asyncio
async def test_finishing_a_command_never_stops_what_it_left_running(tmp_path, backend):
    """As on POSIX: a finished command's leftovers survive chat teardown."""
    tree = _RecordingTree(backend._process_tree)
    backend._process_tree = tree
    toolset, ctx, tools = await _console(backend)
    await toolset.call_tool("execute", {"command": "echo leaves-a-child"}, ctx, tools["execute"])
    await _until(lambda: ("release", "tree-1") in tree.calls)
    backend.kill_all_background(reason="Scratchpad inputs were withdrawn.")
    # Revocation and teardown stop only shells that are still running.
    assert not [c for c in tree.calls if c[0] in {"stop", "force_stop"}]


@pytest.mark.asyncio
async def test_a_tree_that_cannot_be_owned_is_stopped_and_reported(tmp_path, backend):
    tree = _RecordingTree(backend._process_tree, own_error=OSError("Could not start the new process"))
    backend._process_tree = tree
    toolset, ctx, tools = await _console(backend)
    result = await toolset.call_tool(
        "run_in_background", {"command": _command(tmp_path)}, ctx, tools["run_in_background"]
    )
    assert "Could not start the new process" in result
    assert backend.list_background() == []
    (tmp_path / "job.release").touch()
    await asyncio.sleep(0.3)
    assert not (tmp_path / "job.completed").exists(), "the unowned process was stopped"
    execute = await toolset.call_tool("execute", {"command": "echo never"}, ctx, tools["execute"])
    assert "Could not start the new process" in execute


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX starts the process before acquiring ownership")
@pytest.mark.parametrize("tool_name", ["execute", "run_in_background"])
@pytest.mark.asyncio
async def test_ownership_failure_stops_children_that_already_started(tmp_path, backend, monkeypatch, tool_name):
    _command(tmp_path)
    parent = tmp_path / "parent.py"
    parent.write_text(
        "import subprocess,sys,time\n"
        "subprocess.Popen([sys.executable, 'job.py'])\n"
        "time.sleep(60)\n"
    )
    real_tree = backend._process_tree
    backend._process_tree = _RecordingTree(real_tree, own_error=OSError("ownership failed"))
    spawn = asyncio.create_subprocess_exec
    processes = []

    async def spawn_with_started_child(*args, **kwargs):
        process = await spawn(*args, **kwargs)
        processes.append(process)
        # Reproduce the scheduling window where a child starts before the
        # Runtime gets a chance to acquire ownership of its parent.
        await _until(lambda: (tmp_path / "job.starts").exists() and (tmp_path / "job.starts").stat().st_size)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn_with_started_child)
    toolset, ctx, tools = await _console(backend)
    try:
        result = await toolset.call_tool(
            tool_name, {"command": shlex.join([sys.executable, str(parent)])}, ctx, tools[tool_name]
        )
        assert "ownership failed" in result
        assert backend.list_background() == []
        child_pid = int((tmp_path / "job.starts").read_text().strip())
        try:
            child_alive = psutil.Process(child_pid).status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            child_alive = False
        assert not child_alive, "ownership failure must stop the child as well as its parent"
    finally:
        # A failing regression must not itself leave an orphan behind.
        for process in processes:
            await real_tree.stop_async(process, grace_seconds=0)
            await asyncio.wait_for(process.wait(), 5)


@pytest.mark.asyncio
async def test_a_spawn_value_error_is_a_tool_result_not_a_crashed_turn(tmp_path, backend):
    toolset, ctx, tools = await _console(backend)
    result = await toolset.call_tool(
        "run_in_background", {"command": "echo a\x00b"}, ctx, tools["run_in_background"]
    )
    assert result.startswith("Error: ")
    assert backend.list_background() == []


@pytest.mark.asyncio
async def test_a_failing_live_output_observer_never_stops_the_drain(tmp_path, backend):
    """The preview hook failing must not leave the child blocked on a full pipe."""
    from local_runtime.harness import live_output

    calls = []
    original = live_output.LatestSnapshotPublisher.request_update

    def failing_once(self):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("preview stream closed")
        return original(self)

    # Far more output than a pipe buffers, so a dead drain would deadlock.
    script = tmp_path / "flood.py"
    script.write_text("import sys\nfor i in range(4000):\n    sys.stdout.write('x' * 99 + '\\n')\nprint('END')\n")
    command = subprocess.list2cmdline([sys.executable, str(script)]) if sys.platform == "win32" else shlex.join(
        [sys.executable, str(script)]
    )
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(live_output.LatestSnapshotPublisher, "request_update", failing_once)
        result = await asyncio.wait_for(backend.async_execute(command, 20), 15)
    assert result.exit_code == 0
    assert "END" in result.output
    assert "Output capture stopped" not in result.output, "an observer error is not a pipe failure"


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell inherited-pipe contract")
async def test_a_command_that_already_exited_is_not_relabelled_stopped(tmp_path, backend):
    """A stop that reaches only leftovers keeps the command's own outcome."""
    handle = await backend.async_execute_background("sleep 30 & exit 0")
    shell = backend._bg[handle.shell_id]
    # The shell itself has exited; its child still holds the output pipe.
    await _until(lambda: shell.process.returncode is not None)
    assert _running(backend, handle.shell_id)
    assert await backend.async_kill_background(handle.shell_id)
    assert not _running(backend, handle.shell_id)
    snapshot = next(s for s in backend.background_task_snapshots() if s["shell_id"] == handle.shell_id)
    assert snapshot["stopped"] is False
    assert snapshot["exit_code"] == 0


@pytest.mark.asyncio
async def test_a_running_command_that_is_stopped_is_labelled_stopped(tmp_path, backend):
    handle = await backend.async_execute_background(_command(tmp_path))
    await _until(lambda: (tmp_path / "job.starts").exists())
    assert await backend.async_kill_background(handle.shell_id)
    snapshot = next(s for s in backend.background_task_snapshots() if s["shell_id"] == handle.shell_id)
    assert snapshot["stopped"] is True


@pytest.mark.asyncio
async def test_every_background_shell_records_the_call_that_started_it(tmp_path, backend):
    from local_runtime.harness.exec_call_context import (
        bind_exec_tool_call_id,
        reset_exec_tool_call_id,
    )

    toolset, ctx, tools = await _console(backend)
    handed = await toolset.call_tool(
        "execute", {"command": _command(tmp_path, "a"), "timeout": 1}, ctx, tools["execute"]
    )
    started = await toolset.call_tool(
        "run_in_background", {"command": _command(tmp_path, "b")}, ctx, tools["run_in_background"]
    )
    token = bind_exec_tool_call_id("call-from-thread")
    try:
        # A synchronous start crosses to the shell loop; the call goes with it.
        threaded = await asyncio.to_thread(backend.execute_background, _command(tmp_path, "c"))
    finally:
        reset_exec_tool_call_id(token)
    by_id = {s["shell_id"]: s["tool_call_id"] for s in backend.background_task_snapshots()}
    assert by_id[handed.metadata["shell_id"]] == "call"
    assert by_id[started.split()[3]] == "call"
    assert by_id[threaded.shell_id] == "call-from-thread"



@pytest.mark.asyncio
async def test_a_handed_off_command_counts_its_time_from_spawn(tmp_path, backend):
    toolset, ctx, tools = await _console(backend)
    called = time.time()
    result = await toolset.call_tool(
        "execute", {"command": _command(tmp_path), "timeout": 1}, ctx, tools["execute"]
    )
    returned = time.time()
    shell_id = result.metadata["shell_id"]
    running = next(s for s in backend.background_task_snapshots() if s["shell_id"] == shell_id)
    # The foreground second before the handoff counts as elapsed time.
    assert called <= running["started_at"] <= returned - 0.9
    assert running["ended_at"] is None
    (tmp_path / "job.release").touch()
    await _until(lambda: not _running(backend, shell_id))
    done = next(s for s in backend.background_task_snapshots() if s["shell_id"] == shell_id)
    assert done["started_at"] == running["started_at"]
    assert done["ended_at"] >= done["started_at"] + 1


# ── What a finished command leaves behind (every platform) ──────────────


def _python_command(script: Path) -> str:
    args = [sys.executable, "-X", "utf8", "-u", str(script)]
    return subprocess.list2cmdline(args) if sys.platform == "win32" else shlex.join(args)


def _spawning_script(tmp_path: Path, marker: Path, *, child_stdout: str) -> str:
    """A parent that starts a long-lived child, records its PID, then exits."""
    script = tmp_path / "spawning parent.py"
    script.write_text(
        "import json,pathlib,subprocess,sys\n"
        "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)'],"
        f" stdin=subprocess.DEVNULL, stdout={child_stdout}, stderr={child_stdout})\n"
        f"pathlib.Path({str(marker)!r}).write_text(json.dumps(child.pid))\n"
        "print('parent-exits',flush=True)\n", encoding="utf-8",
    )
    return _python_command(script)


async def _wait_for_pid(marker: Path, timeout: float = 10) -> psutil.Process:
    async with asyncio.timeout(timeout):
        while True:
            try:
                return psutil.Process(json.loads(marker.read_text()))
            except (FileNotFoundError, json.JSONDecodeError):
                await asyncio.sleep(0.02)


def _kill_quietly(process: psutil.Process | None) -> None:
    if process is None:
        return
    try:
        process.kill()
        process.wait(timeout=5)
    except psutil.NoSuchProcess:
        pass


@pytest.mark.asyncio
async def test_what_a_finished_command_left_running_survives_chat_teardown(tmp_path):
    """An app a command opened is not killed with the chat, on any platform."""
    marker = tmp_path / "survivor.json"
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True)
    child = None
    try:
        result = await backend.async_execute(
            _spawning_script(tmp_path, marker, child_stdout="subprocess.DEVNULL"), 10,
        )
        assert result.exit_code == 0, result.output
        child = await _wait_for_pid(marker)
        # Chat close, eviction and Scratchpad revocation all end here.
        backend.kill_all_background(reason="chat closed")
        await asyncio.sleep(0.5)
        assert child.is_running()
    finally:
        _kill_quietly(child)


@pytest.mark.asyncio
async def test_a_runtime_crash_leaves_what_a_finished_command_started(tmp_path):
    """An editor or browser a command opened outlives a Runtime that dies."""
    marker = tmp_path / "opened app.json"
    host_script = tmp_path / "runtime host.py"
    host_script.write_text(
        "import asyncio\n"
        "from local_runtime.harness.backend import SandboxedLocalBackend\n"
        "async def main():\n"
        f"    backend = SandboxedLocalBackend(root_dir={str(tmp_path)!r}, enable_execute=True)\n"
        f"    await backend.async_execute({_spawning_script(tmp_path, marker, child_stdout='subprocess.DEVNULL')!r}, 10)\n"
        "    await asyncio.Event().wait()\n"
        "asyncio.run(main())\n", encoding="utf-8",
    )
    host = subprocess.Popen([sys.executable, str(host_script)], env=os.environ.copy())
    child = None
    try:
        child = await _wait_for_pid(marker, timeout=30)
        host.kill()  # SIGKILL / TerminateProcess: no cleanup code runs in the host.
        host.wait(timeout=10)
        await asyncio.sleep(0.5)
        assert child.is_running()
    finally:
        if host.poll() is None:
            host.kill()
        _kill_quietly(child)
