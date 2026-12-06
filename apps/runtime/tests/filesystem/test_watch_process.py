from __future__ import annotations

import asyncio
import json
import sys
from contextlib import asynccontextmanager

import psutil
import pytest
from local_runtime.watch_process import watch_in_process
from local_runtime.workspace.watch import (
    ALL_CONFIG_CHANGE_KINDS,
    WorkspaceWatchLoop,
)
from watchfiles import Change


async def test_helper_error_preserves_native_failure_reason(tmp_path):
    with pytest.raises(RuntimeError, match="FileNotFoundError"):
        async with watch_in_process({
            "mode": "filesystem", "roots": [str(tmp_path / "missing")], "debounce": 50,
        }) as messages:
            await asyncio.wait_for(anext(messages), 5)


@pytest.mark.parametrize("flag,expected", [
    ("resync", ALL_CONFIG_CHANGE_KINDS),
    ("ready", ALL_CONFIG_CHANGE_KINDS),
])
async def test_config_reconciles_coalesced_notifications(tmp_path, monkeypatch, flag, expected):
    from local_runtime.workspace import watch as module

    received = asyncio.Queue()

    async def changed(kinds):
        received.put_nowait(kinds)

    @asynccontextmanager
    async def overflow(_options):
        async def messages():
            # Earlier events were coalesced. The surviving path alone must not
            # narrow the refresh and lose an earlier MCP/permissions change.
            yield {
                flag: True,
                "changes": [(Change.modified, str(tmp_path / ".cairnly/skills/SKILL.md"))],
            }
            await asyncio.Event().wait()
        yield messages()

    monkeypatch.setattr(module, "watch_in_process", overflow)
    loop = WorkspaceWatchLoop(
        workspace_root=tmp_path, user_data_dir=tmp_path, on_change=changed,
    )
    monkeypatch.setattr(loop, "_watch_roots", lambda: [tmp_path])
    loop.start()
    try:
        assert await asyncio.wait_for(received.get(), 5) == expected
    finally:
        await loop.stop()


async def test_helper_exits_when_parent_disappears(tmp_path):
    script = """
import asyncio, json, sys
from local_runtime.watch_process import watch_in_process
spawn = asyncio.create_subprocess_exec
children = []
async def record_spawn(*args, **kwargs):
    process = await spawn(*args, **kwargs)
    children.append(process)
    return process
asyncio.create_subprocess_exec = record_spawn
async def main():
    async with watch_in_process({
        'mode': 'filesystem', 'roots': [sys.argv[1]], 'debounce': 50,
    }) as messages:
        await anext(messages)
        print(json.dumps({'pid': children[0].pid}), flush=True)
        await asyncio.Event().wait()
asyncio.run(main())
"""
    parent = await asyncio.create_subprocess_exec(
        sys.executable, "-u", "-c", script, str(tmp_path),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    child = None
    try:
        line = await asyncio.wait_for(parent.stdout.readline(), 5)
        assert line, (await parent.stderr.read()).decode()
        child = psutil.Process(json.loads(line)["pid"])
        parent.kill()
        await asyncio.wait_for(parent.wait(), 5)
        async with asyncio.timeout(5):
            while child.is_running() and child.status() != psutil.STATUS_ZOMBIE:
                await asyncio.sleep(0.02)
    finally:
        if parent.returncode is None:
            parent.kill()
        await parent.wait()
        if child is not None and child.is_running():
            try:
                child.kill()
            except psutil.NoSuchProcess:
                pass


async def test_slow_consumer_coalesces_pending_notifications(tmp_path, monkeypatch):
    marker = tmp_path / "all-events-written"
    script = """
import json, pathlib, sys
json.loads(sys.stdin.buffer.readline())
for i in range(1000):
    print(json.dumps({'paths': [str(i)], 'resync': False}), flush=True)
pathlib.Path(sys.argv[1]).touch()
sys.stdin.buffer.read()
"""
    spawn = asyncio.create_subprocess_exec

    async def burst_process(*_args, **kwargs):
        return await spawn(sys.executable, "-u", "-c", script, str(marker), **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", burst_process)
    async with watch_in_process({}) as messages:
        async with asyncio.timeout(5):
            while not marker.exists():
                await asyncio.sleep(0.01)
        # Let the last pipe-read callback finish while the consumer stays idle.
        await asyncio.sleep(0.1)
        message = await asyncio.wait_for(anext(messages), 1)
        assert message == {"paths": ["999"], "resync": True}
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(anext(messages), 0.1)
