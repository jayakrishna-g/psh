"""Run the standalone client entrypoint as a process, through a real ACP agent."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
from pathlib import Path

import pytest

AGENT = Path(__file__).parent / "fixtures" / "sdk_agent.py"


def run_cli(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "local_runtime.acp", *args],
        capture_output=True,
        text=True,
        timeout=15,
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[2])},
    )


def test_cli_probes_an_arbitrary_harness_without_creating_a_session() -> None:
    result = run_cli("probe", "--command", sys.executable, f"--arg={AGENT}")
    assert result.returncode == 0, result.stderr
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    assert [frame["type"] for frame in frames] == ["initialized"]
    assert frames[0]["result"]["agentInfo"]["name"] == "sdk-test-agent"


def test_cli_streams_a_prompt_and_reports_its_terminal_response(tmp_path: Path) -> None:
    result = run_cli(
        "prompt",
        "--command",
        sys.executable,
        f"--arg={AGENT}",
        "--cwd",
        str(tmp_path),
        "--text",
        "hello from cli",
    )
    assert result.returncode == 0, result.stderr
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    assert [frame["type"] for frame in frames] == [
        "initialized",
        "session_started",
        "session_update",
        "session_update",
        "prompt_completed",
    ]
    assert [
        frame["update"]["content"]["text"] for frame in frames if frame["type"] == "session_update"
    ] == [
        "Echo: ",
        "hello from cli",
    ]
    assert frames[-1]["result"]["stopReason"] == "end_turn"


def test_cli_reports_missing_executable_with_a_nonzero_exit_code() -> None:
    result = run_cli("probe", "--command", "cairnly-acp-missing-executable")
    assert result.returncode == 1
    error = json.loads(result.stderr.strip())
    assert error["type"] == "error"
    assert error["code"] == "executable_not_found"


def test_cli_keeps_permission_prompts_structured_and_denies_them_by_default(tmp_path: Path) -> None:
    result = run_cli(
        "prompt",
        "--command",
        sys.executable,
        f"--arg={AGENT}",
        "--cwd",
        str(tmp_path),
        "--text",
        "permission",
    )
    assert result.returncode == 0, result.stderr
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    assert (
        next(frame for frame in frames if frame["type"] == "permission_request")["request"][
            "options"
        ][0]["optionId"]
        == "opaque-allow-42"
    )
    output = next(frame for frame in frames if frame["type"] == "session_update")
    assert json.loads(output["update"]["content"]["text"]) == {"outcome": {"outcome": "cancelled"}}


def test_cli_can_select_a_one_time_permission_from_stdin(tmp_path: Path) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "local_runtime.acp",
            "prompt",
            "--command",
            sys.executable,
            f"--arg={AGENT}",
            "--cwd",
            str(tmp_path),
            "--text",
            "permission",
            "--permissions",
            "ask",
        ],
        input="1\n",
        capture_output=True,
        text=True,
        timeout=15,
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[2])},
    )
    assert result.returncode == 0, result.stderr
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    output = next(frame for frame in frames if frame["type"] == "session_update")
    assert (
        json.loads(output["update"]["content"]["text"])["outcome"]["optionId"] == "opaque-allow-42"
    )


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX SIGINT exit-code assertion")
def test_ctrl_c_exits_even_while_interactive_approval_is_waiting(tmp_path: Path) -> None:
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "local_runtime.acp",
            "prompt",
            "--command",
            sys.executable,
            f"--arg={AGENT}",
            "--cwd",
            str(tmp_path),
            "--text",
            "permission",
            "--permissions",
            "ask",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[2])},
    )
    try:
        assert json.loads(process.stdout.readline())["type"] == "initialized"
        assert json.loads(process.stdout.readline())["type"] == "session_started"
        assert json.loads(process.stdout.readline())["type"] == "permission_request"
        process.send_signal(signal.SIGINT)
        assert process.wait(timeout=3) == 130
    finally:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=3)
