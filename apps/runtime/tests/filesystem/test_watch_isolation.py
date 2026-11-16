from __future__ import annotations

import asyncio
import os
import runpy
from pathlib import Path

import psutil
import pytest
import watchfiles.main
from local_runtime.filesystem.watch import FilesystemWatchService
from local_runtime.workspace.watch import SingleFileWatchLoop, WorkspaceWatchLoop

# Each slow native watch helper is a fresh interpreter; its start-up is what
# slows on a busy host, so waits for it use the shared budget.
from tests.runtime._deadlines import budget


@pytest.fixture
def slow_native_watch(tmp_path, monkeypatch):
    hook = Path(__file__).parents[1] / "fixtures" / "slow_watchfiles"
    marker = tmp_path / "watch-constructor"
    monkeypatch.setenv("TEST_WATCH_MARKER", str(marker))
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join(filter(None, (
        str(hook), os.environ.get("PYTHONPATH"),
    ))))
    # The old in-process implementation and the new helper see the same fault.
    monkeypatch.setattr(watchfiles.main, "RustNotify", watchfiles.main.RustNotify)
    runpy.run_path(str(hook / "sitecustomize.py"))
    return marker


@pytest.mark.parametrize("kind", ["filesystem", "workspace-config", "single-file"])
async def test_native_watcher_setup_cannot_stall_serving_event_loop(
    tmp_path, monkeypatch, slow_native_watch, kind,
):
    root = tmp_path / "project"
    root.mkdir()

    async def changed(*_args):
        pass

    if kind == "filesystem":
        service = FilesystemWatchService(changed)
        await service.subscribe("socket", "workspace", root)
        close = service.close
    else:
        if kind == "workspace-config":
            service = WorkspaceWatchLoop(
                workspace_root=root, user_data_dir=root, on_change=changed,
            )
            monkeypatch.setattr(service, "_watch_roots", lambda: [root])
        else:
            service = SingleFileWatchLoop(root / "mcp.json", on_change=changed)
        service.start()
        close = service.stop

    clock = asyncio.get_running_loop()
    previous = clock.time()
    gaps = []
    try:
        async with asyncio.timeout(10):
            while not slow_native_watch.with_suffix(".ready").exists():
                await asyncio.sleep(0.01)
                now = clock.time()
                gaps.append(now - previous)
                previous = now
        assert max(gaps) < 0.5, "native watcher initialization starved the runtime"
        assert int(slow_native_watch.read_text()) != os.getpid()
    finally:
        await close()


@pytest.mark.parametrize("kind", ["filesystem", "workspace-config", "single-file"])
async def test_stop_reaps_helper_even_during_native_setup(
    tmp_path, monkeypatch, slow_native_watch, kind,
):
    monkeypatch.setenv("TEST_WATCH_DELAY_MS", "30000")
    root = tmp_path / "project"
    root.mkdir()

    async def changed(*_args):
        pass

    if kind == "filesystem":
        service = FilesystemWatchService(changed)
        await service.subscribe("socket", "workspace", root)

        async def close():
            await service.unsubscribe("socket")
    else:
        if kind == "workspace-config":
            service = WorkspaceWatchLoop(
                workspace_root=root, user_data_dir=root, on_change=changed,
            )
            monkeypatch.setattr(service, "_watch_roots", lambda: [root])
        else:
            service = SingleFileWatchLoop(root / "mcp.json", on_change=changed)
        service.start()
        close = service.stop

    try:
        async with asyncio.timeout(budget(5)):
            while not slow_native_watch.exists():
                await asyncio.sleep(0.01)
        pid = int(slow_native_watch.read_text())
        assert pid != os.getpid()
        await asyncio.wait_for(close(), 3)
        assert not psutil.pid_exists(pid), "stopped watcher must not remain on the host"
        assert not slow_native_watch.with_suffix(".ready").exists()
    finally:
        await close()


async def test_cancellation_during_spawn_reaps_the_created_helper(tmp_path, monkeypatch):
    from local_runtime.watch_process import watch_in_process

    spawn = asyncio.create_subprocess_exec
    spawned = asyncio.Event()
    release = asyncio.Event()
    processes = []

    async def delayed_spawn(*args, **kwargs):
        process = await spawn(*args, **kwargs)
        processes.append(process)
        spawned.set()
        await release.wait()
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed_spawn)

    async def run():
        async with watch_in_process({
            "mode": "filesystem", "roots": [str(tmp_path)], "debounce": 50,
        }) as messages:
            await anext(messages)

    task = asyncio.create_task(run())
    try:
        await asyncio.wait_for(spawned.wait(), 5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 3)
        assert processes[0].returncode is not None
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_helper_failure_restarts_and_resyncs_subscribers(tmp_path, monkeypatch):
    processes = []
    spawn = asyncio.create_subprocess_exec

    async def record_spawn(*args, **kwargs):
        process = await spawn(*args, **kwargs)
        processes.append(process)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", record_spawn)
    events = asyncio.Queue()

    async def emit(_sid, event):
        events.put_nowait(event)

    service = FilesystemWatchService(emit)
    try:
        await service.subscribe("socket", "ws", tmp_path)
        assert (await asyncio.wait_for(events.get(), 5))["resync"]
        processes[0].kill()
        (tmp_path / "missed.txt").write_text("changed while watcher was down")
        assert (await asyncio.wait_for(events.get(), 5))["resync"]
        assert len(processes) == 2
        assert processes[0].returncode is not None
    finally:
        await service.close()
    assert all(process.returncode is not None for process in processes)


async def test_repeated_cancellation_cannot_interrupt_helper_cleanup(tmp_path, monkeypatch):
    from local_runtime import watch_process as module

    stopping = asyncio.Event()
    release = asyncio.Event()
    ready = asyncio.Event()
    processes = []
    stop_process = module._stop_process

    async def delayed_stop(process):
        processes.append(process)
        stopping.set()
        await release.wait()
        await stop_process(process)

    monkeypatch.setattr(module, "_stop_process", delayed_stop)

    async def run():
        async with module.watch_in_process({
            "mode": "filesystem", "roots": [str(tmp_path)], "debounce": 50,
        }) as messages:
            await anext(messages)
            ready.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(run())
    try:
        await asyncio.wait_for(ready.wait(), 5)
        task.cancel()
        await asyncio.wait_for(stopping.wait(), 3)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 3)
        assert processes[0].returncode is not None
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        for process in processes:
            await stop_process(process)


@pytest.mark.parametrize("kind", ["workspace-config", "single-file"])
async def test_config_edit_during_native_setup_is_reconciled(
    tmp_path, monkeypatch, slow_native_watch, kind,
):
    root = tmp_path / "project"
    root.mkdir()
    config = root / "mcp.json"
    config.write_text("initial")
    observed = asyncio.Queue()

    async def changed(*_args):
        observed.put_nowait(config.read_text())

    if kind == "workspace-config":
        service = WorkspaceWatchLoop(
            workspace_root=root, user_data_dir=root, on_change=changed,
        )
        monkeypatch.setattr(service, "_watch_roots", lambda: [root])
    else:
        service = SingleFileWatchLoop(config, on_change=changed)
    service.start()
    try:
        async with asyncio.timeout(budget(5)):
            while not slow_native_watch.exists():
                await asyncio.sleep(0.01)
        # No native watch exists yet, so this cannot generate a file event.
        config.write_text("edited while installing watches")
        assert await asyncio.wait_for(observed.get(), 4) == "edited while installing watches"
    finally:
        await service.stop()
