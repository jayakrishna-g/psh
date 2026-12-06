"""The Cairnly-owned background tools keep the result text the model already knows."""

from __future__ import annotations

import asyncio
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


async def _tools(backend, **deps):
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    ctx = RunContext(deps=HarnessDeps(backend=backend, **deps), model=TestModel(), usage=RunUsage())
    tools = await toolset.get_tools(ctx)

    async def call(name, **args):
        return await toolset.call_tool(name, args, ctx, tools[name])

    return call


@pytest.fixture
def backend(tmp_path: Path):
    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    yield backend
    backend.kill_all_background()


def _wait_command(tmp_path: Path) -> str:
    """Print, then wait for a release file; a script keeps cmd.exe quoting simple."""
    script = tmp_path / "wait.py"
    script.write_text(
        "import pathlib,time\n"
        "print('started',flush=True)\n"
        f"while not pathlib.Path({str(tmp_path / 'release')!r}).exists(): time.sleep(.01)\n",
        encoding="utf-8",
    )
    return subprocess.list2cmdline([sys.executable, str(script)]) if os.name == "nt" else shlex.join(
        [sys.executable, str(script)]
    )


async def _until(check, timeout: float = 5):
    async with asyncio.timeout(timeout):
        while not await check():
            await asyncio.sleep(0.02)


@pytest.mark.asyncio
async def test_the_shell_lifecycle_reads_as_before(tmp_path, backend):
    call = await _tools(backend)
    assert await call("list_shells") == "No background shells."
    started = await call("run_in_background", command=_wait_command(tmp_path))
    match = re.fullmatch(
        r"Started background shell (bg_\d+) \(pid \d+\)\.\n"
        r"Use read_output\('\1'\) to see its output so far and kill_shell\('\1'\) to stop it\.",
        started,
    )
    assert match, started
    shell_id = match.group(1)

    async def printed():
        return "started" in await call("read_output", shell_id=shell_id)

    await _until(printed)
    assert await call("read_output", shell_id=shell_id) == f"[{shell_id}] running\n(no new output)"
    listing = await call("list_shells")
    assert listing.startswith(f"{shell_id}  running  ")
    assert await call("kill_shell", shell_id=shell_id) == f"Killed background shell {shell_id}."
    # The kill returned only after the tree stopped, so the list is current.
    assert (await call("list_shells")).startswith(f"{shell_id}  exited(")
    assert await call("kill_shell", shell_id=shell_id) == (
        f"Background shell {shell_id} was already finished or unknown."
    )
    assert re.match(rf"\[{shell_id}\] exited \(code -?\d+\)\n", await call("read_output", shell_id=shell_id))


@pytest.mark.asyncio
async def test_a_finished_shell_reports_its_exit_code(tmp_path, backend):
    call = await _tools(backend)
    command = f'"{sys.executable}" -c "print(\'done\'); raise SystemExit(3)"'
    shell_id = (await call("run_in_background", command=command)).split()[3]

    async def exited():
        return "exited (code 3)" in await call("read_output", shell_id=shell_id) or not any(
            info.running for info in backend.list_background()
        )

    await _until(exited)
    assert (await call("list_shells")) == f"{shell_id}  exited(3)  {command}"


@pytest.mark.asyncio
async def test_unknown_shells_are_reported_not_raised(backend):
    call = await _tools(backend)
    assert await call("read_output", shell_id="bg_99") == "[bg_99] exited (code None)\nNo such background shell: bg_99"
    assert await call("kill_shell", shell_id="bg_99") == "Background shell bg_99 was already finished or unknown."


@pytest.mark.asyncio
async def test_a_backend_without_background_shells_says_so(tmp_path):
    from local_runtime.harness.capabilities.console import background

    class FilesOnly:
        pass

    ctx = RunContext(deps=HarnessDeps(backend=FilesOnly()), model=TestModel(), usage=RunUsage())
    for tool, args in ((background.run_in_background, {"command": "echo"}),
                       (background.read_output, {"shell_id": "bg_1"}),
                       (background.kill_shell, {"shell_id": "bg_1"}),
                       (background.list_shells, {})):
        assert await tool(ctx, **args) == background.UNSUPPORTED


@pytest.mark.asyncio
async def test_kill_shell_stops_a_shell_owned_by_another_loop(tmp_path, backend):
    call = await _tools(backend)
    handle = await asyncio.to_thread(backend.execute_background, _wait_command(tmp_path))
    assert await call("kill_shell", shell_id=handle.shell_id) == f"Killed background shell {handle.shell_id}."
    assert not next(info for info in backend.list_background() if info.shell_id == handle.shell_id).running


class _Watching:
    """A listener with wakeups available, watching the given tasks."""

    available = True

    def __init__(self) -> None:
        self.watches: list[dict] = []

    def list_active(self, chat_id: str) -> list[dict]:
        assert chat_id == "chat1"
        return self.watches


@pytest.mark.asyncio
async def test_reading_a_watched_task_says_to_end_the_turn(tmp_path, backend):
    listener = _Watching()
    call = await _tools(backend, task_listener=listener, chat_id="chat1")
    started = await call("run_in_background", command=_wait_command(tmp_path))
    shell_id = re.search(r"(bg_\d+)", started).group(1)
    # Starting says how to be woken.
    assert started.endswith(f"To be woken when it finishes, task_listen('{shell_id}') and end your turn.")

    # Not watched yet: reading is plain.
    assert "You are watching" not in await call("read_output", shell_id=shell_id)

    listener.watches = [{"task_id": shell_id, "description": "Wait for the build"}]
    read = await call("read_output", shell_id=shell_id)
    assert read.endswith(
        f"You are watching {shell_id} and will be woken when it exits: end your turn "
        "now unless you have other work, rather than reading it again to wait."
    )
    (tmp_path / "release").touch()

    async def exited():
        return "exited" in await call("read_output", shell_id=shell_id)

    await _until(exited)
    # Finished: no reminder, though the wakeup is still to be delivered.
    assert "You are watching" not in await call("read_output", shell_id=shell_id)
