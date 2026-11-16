"""Native Windows shell and process-tree regressions; never emulate cmd on POSIX."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import uuid

import psutil
import pytest
from local_runtime.harness.backend import SandboxedLocalBackend
from tests.harness.test_managed_shell import _kill_quietly, _spawning_script, _wait_for_pid

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="requires native Windows cmd.exe and taskkill")


def python_command(script, *args):
    return subprocess.list2cmdline([sys.executable, "-X", "utf8", "-u", str(script), *args])


@pytest.mark.asyncio
@pytest.mark.parametrize("command,expected", [
    ("echo builtin-ok", ["builtin-ok"]),
    ("(echo first&echo second)", ["first", "second"]),
    ("echo literal^&value", ["literal&value"]),
    ("echo pipe-ok|findstr /x pipe-ok", ["pipe-ok"]),
    ('"%COMSPEC%" /d /c "echo nested-ok"', ["nested-ok"]),
    ('cmd /d /c "exit /b 7" && echo wrong || echo recovered', ["recovered"]),
])
async def test_cmd_syntax(shell_execute, command, expected):
    code, output = await shell_execute(command)
    assert code == 0, output
    assert output.splitlines() == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("arguments,tail", [
    (["", "tail"], '"" tail'),
    (["hello world", "&|<>^()"], '"hello world" "&|<>^()"'),
    (["C:\\folder with spaces\\", "plain\\"], '"C:\\folder with spaces\\\\" plain\\'),
    (["环境", "日本語"], '"环境" "日本語"'),
    (['say "hello"'], r'"say \"hello\""'),
])
async def test_arguments_reach_python_unchanged(shell_execute, tmp_path, arguments, tail):
    script = tmp_path / "argv probe 环境.py"
    script.write_text("import json,sys; print(json.dumps(sys.argv[1:]))", encoding="utf-8")
    code, output = await shell_execute(f"{python_command(script)} {tail}")
    assert code == 0, output
    assert json.loads(output) == arguments


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", [".cmd", ".bat"])
async def test_quoted_batch_path_preserves_arguments_and_exit_code(shell_execute, tmp_path, suffix):
    directory = tmp_path / "batch tools"
    directory.mkdir()
    script = directory / ("quoted tool" + suffix)
    script.write_text('@echo off\necho [%~1]\nexit /b 7\n', encoding="utf-8")
    code, output = await shell_execute(f'"{script}" "message with spaces"')
    assert code == 7, output
    assert output.strip() == "[message with spaces]"


@pytest.mark.asyncio
async def test_explicit_powershell_invocation(shell_execute):
    powershell = shutil.which("powershell.exe")
    if powershell is None:
        pytest.skip("Windows PowerShell is not installed")
    code, output = await shell_execute(
        f'"{powershell}" -NoProfile -NonInteractive -Command "Write-Output \'powershell-ok\'; exit 7"',
    )
    assert code == 7, output
    assert output.strip() == "powershell-ok"


@pytest.mark.asyncio
async def test_environment_expansion_uses_inherited_ordinary_variables(shell_execute, monkeypatch):
    monkeypatch.setenv("SHELL_TEST_VALUE", "value with spaces")
    # Unix shell hints on a Windows host must not change the chosen shell.
    monkeypatch.setenv("SHELL", "/not/a/windows/shell")
    code, output = await shell_execute('echo [%SHELL_TEST_VALUE%]')
    assert code == 0, output
    assert output.strip() == "[value with spaces]"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["unset", "path-with-spaces"])
async def test_comspec_resolution(shell_execute, monkeypatch, tmp_path, mode):
    if mode == "unset":
        monkeypatch.delenv("ComSpec", raising=False)
    else:
        directory = tmp_path / "custom shell"
        directory.mkdir()
        shell = directory / "cmd.exe"
        shutil.copy2(os.environ["ComSpec"], shell)
        monkeypatch.setenv("ComSpec", str(shell))
    code, output = await shell_execute("echo resolved-shell")
    assert code == 0, output
    assert output.strip() == "resolved-shell"


@pytest.mark.asyncio
async def test_cwd_and_relative_paths_with_spaces_and_unicode(shell_execute, tmp_path):
    (tmp_path / "source 文件.txt").write_text("copied content", encoding="utf-8")
    code, output = await shell_execute('copy /y "source 文件.txt" "destination 文件.txt" >nul')
    assert code == 0, output
    assert (tmp_path / "destination 文件.txt").read_text(encoding="utf-8") == "copied content"


@pytest.mark.asyncio
async def test_missing_command_cannot_report_success(shell_execute):
    code, output = await shell_execute("missing_shell_command_" + uuid.uuid4().hex)
    assert code != 0
    assert output.strip()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["nonzero", "stdin-eof", "interleaved", "utf8", "large-output"])
async def test_output_and_exit_contract(shell_execute, tmp_path, case):
    programs = {
        "nonzero": "import sys; print('before failure'); sys.exit(23)",
        "stdin-eof": "import sys; print(repr(sys.stdin.read()))",
        "interleaved": "import sys; print('first',flush=True); print('second',file=sys.stderr,flush=True); print('third',flush=True)",
        "utf8": "print('环境 日本語')",
        "large-output": "import sys; sys.stdout.write('x'*300000+'\\nFINAL-MARKER\\n')",
    }
    script = tmp_path / "output probe.py"
    script.write_text(programs[case], encoding="utf-8")
    code, output = await shell_execute(python_command(script))
    assert code == (23 if case == "nonzero" else 0), output
    if case == "large-output":
        assert "FINAL-MARKER" in output
    else:
        expected = {
            "nonzero": "before failure", "stdin-eof": "''",
            "interleaved": "first\nsecond\nthird", "utf8": "环境 日本語",
        }
        assert "\n".join(output.splitlines()) == expected[case]


@pytest.fixture
def tree_case(tmp_path):
    """Own only synthetic Python descendants and clean them even on assertion failure."""
    marker = tmp_path / "tree pids.json"
    script = tmp_path / "process tree.py"
    script.write_text(
        "import json,os,pathlib,subprocess,sys,time\n"
        "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)'])\n"
        f"pathlib.Path({str(marker)!r}).write_text(json.dumps([os.getpid(),child.pid]))\n"
        "print('tree-ready',flush=True)\n"
        "time.sleep(120)\n", encoding="utf-8",
    )
    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True,
    )
    processes = []

    async def started():
        async with asyncio.timeout(10):
            while True:
                try:
                    ids = json.loads(marker.read_text())
                    processes.extend(psutil.Process(pid) for pid in ids)
                    return
                except (FileNotFoundError, json.JSONDecodeError):
                    await asyncio.sleep(0.02)

    async def stopped():
        assert processes, "the synthetic process tree must actually start"
        async with asyncio.timeout(10):
            while any(p.is_running() for p in processes):
                await asyncio.sleep(0.02)

    yield backend, python_command(script), started, stopped
    backend.kill_all_background()
    # psutil handles remember process identity; do not signal a reused PID.
    for process in reversed(processes):
        try:
            process.kill()
            process.wait(timeout=5)
        except psutil.NoSuchProcess:
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize("execution", ["foreground", "sync"])
async def test_timeout_stops_descendants(tree_case, execution):
    backend, command, started, stopped = tree_case
    task = asyncio.create_task(
        asyncio.to_thread(backend.execute, command, 5)
        if execution == "sync" else backend.async_execute(command, 5),
    )
    try:
        await started()
        result = await asyncio.wait_for(task, 20)
        assert result.exit_code == 124, result.output
        assert "tree-ready" in result.output
        await stopped()
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_cancellation_stops_descendants(tree_case):
    backend, command, started, stopped = tree_case
    task = asyncio.create_task(backend.async_execute(command, 60))
    try:
        await started()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 20)
        await stopped()
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_all", [False, True])
async def test_background_stop_kills_only_its_tree(tree_case, stop_all):
    backend, command, started, stopped = tree_case
    # A sibling that is not owned by the backend must survive taskkill /T.
    sibling = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    try:
        handle = backend.execute_background(command)
        await started()
        if stop_all:
            backend.kill_all_background()
        else:
            assert backend.kill_background(handle.shell_id)
        await stopped()
        assert sibling.poll() is None
    finally:
        sibling.kill()
        sibling.wait(timeout=5)


async def _wait_gone(process, timeout=10):
    async with asyncio.timeout(timeout):
        while True:
            try:
                if not process.is_running() or process.status() == psutil.STATUS_ZOMBIE:
                    return
            except psutil.NoSuchProcess:
                return
            await asyncio.sleep(0.02)


@pytest.mark.asyncio
async def test_stopping_a_shell_reaches_a_grandchild_whose_parent_exited(tmp_path):
    """taskkill /T cannot find a child whose cmd.exe and parent already exited."""
    marker = tmp_path / "orphan.json"
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True)
    child = None
    try:
        # The child keeps the captured pipe, so the shell is still running.
        handle = await backend.async_execute_background(
            _spawning_script(tmp_path, marker, child_stdout="sys.stdout")
        )
        child = await _wait_for_pid(marker)
        async with asyncio.timeout(10):
            while psutil.pid_exists(handle.pid):
                await asyncio.sleep(0.02)
        assert child.is_running(), "only the orphaned grandchild remains"
        assert await backend.async_kill_background(handle.shell_id)
        await _wait_gone(child)
    finally:
        backend.kill_all_background()
        _kill_quietly(child)
