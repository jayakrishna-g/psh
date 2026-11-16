"""Real shell effects, including the Windows cmd.exe quote boundary."""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys

import pytest


def shell_command(*args: str) -> str:
    return subprocess.list2cmdline(args) if sys.platform == "win32" else shlex.join(args)


@pytest.mark.asyncio
async def test_quoted_python_code_produces_output(shell_execute):
    # A zero exit code with empty stdout is the original Windows failure.
    code, output = await shell_execute(f'{shell_command(sys.executable)} -c "print(1+1)"')
    assert code == 0, output
    assert output.strip() == "2"


@pytest.mark.asyncio
async def test_quoted_command_path_and_argument(shell_execute, tmp_path):
    tool_dir = tmp_path / "tools with spaces"
    tool_dir.mkdir()
    if sys.platform == "win32":
        # A cmd wrapper avoids copying Python without its required DLLs and
        # does not require Windows symlink privileges.
        tool = tool_dir / "python tool.cmd"
        tool.write_text(f'@"{sys.executable}" %*\r\n', encoding="utf-8")
    else:
        tool = tool_dir / "python tool"
        tool.symlink_to(sys.executable)
    code, output = await shell_execute(shell_command(
        str(tool), "-c", "import json,sys; print(json.dumps(sys.argv[1:]))", "hello world",
    ))
    assert code == 0, output
    assert json.loads(output) == ["hello world"]


@pytest.mark.asyncio
async def test_quoted_redirect_and_chaining_have_real_effects(shell_execute, tmp_path):
    target = tmp_path / "output with spaces.txt"
    command = shell_command(sys.executable, "-c", "print(1+1)")
    code, output = await shell_execute(
        f"{command} > {shell_command(str(target))} && "
        + shell_command(sys.executable, "-c", "print('after redirect')"),
    )
    assert code == 0, output
    assert target.read_text().strip() == "2"
    assert output.strip() == "after redirect"


@pytest.mark.asyncio
async def test_quoted_git_message_creates_commit(shell_execute, tmp_path, monkeypatch):
    git = shutil.which("git")
    if git is None:
        pytest.skip("git is not installed")
    # Neither inherited Git routing nor user signing/hooks may affect this repo.
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    subprocess.run([git, "init", "--quiet", str(tmp_path)], check=True, capture_output=True)
    message = "quoted commit message with spaces"
    code, output = await shell_execute(shell_command(
        git, "-c", "user.name=Shell Test", "-c", "user.email=shell@example.invalid",
        "-c", "commit.gpgSign=false", "-c", f"core.hooksPath={tmp_path / 'no hooks'}",
        "commit", "--allow-empty", "-m", message,
    ))
    assert code == 0, output
    result = subprocess.run(
        [git, "log", "-1", "--format=%s"], cwd=tmp_path, check=True, capture_output=True, text=True,
    )
    assert result.stdout.strip() == message
