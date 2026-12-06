"""CLI subprocess proof for serialized ownership, restart and stop."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
import psutil

from tests.runtime._deadlines import budget, cli_timeout

CHILD = Path(__file__).with_name("_daemon_control_process.py")
# This checks lifecycle correctness, not startup speed. Cold imports and the
# graceful shutdown budget share the controller deadline on loaded CI workers.
STARTUP_TIMEOUT = cli_timeout(90)
CONTROLLER_TIMEOUT = budget(105)


def _parse_one_result(result: subprocess.CompletedProcess[str]) -> dict[str, object]:
    lines = result.stdout.splitlines()
    assert len(lines) == 1, (
        f"CLI emitted an invalid protocol response: {result.stdout!r}\n{result.stderr}"
    )
    payload = json.loads(lines[0])
    assert isinstance(payload, dict)
    return payload


def test_cli_mixed_local_ssh_start_reuse_restart_and_stop_have_one_authority(tmp_path: Path):
    env = {
        **os.environ,
        "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
        "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
        "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
        "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"),
        "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
        "LOAD_INFRA_ENV": "0",
        "DEV_MODE": "true",
        "PYTHONUNBUFFERED": "1",
    }
    for key in (
        "CAIRNLY_RUNTIME_CLIENT_UID_HASH",
        "CAIRNLY_RUNTIME_INSTANCE_ID",
        "CAIRNLY_RUNTIME_INSTANCE_DIR",
        "CAIRNLY_RUNTIME_LOG_ID",
        "CAIRNLY_RUNTIME_CLIENT_ID",
        "CAIRNLY_RUNTIME_INSTANCE",
        "CAIRNLY_RUNTIME_VERSION",
        "CAIRNLY_RUNTIME_PLATFORM_KEY",
        "PYAPP",
        "PYAPP_EXEC_MODULE",
        "PYAPP_EXEC_SCRIPT",
        "PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME",
    ):
        env.pop(key, None)
    controllers: list[subprocess.Popen[str]] = []

    def launch(name: str, *args: str) -> subprocess.Popen[str]:
        child = subprocess.Popen(
            [sys.executable, str(CHILD), *args, "--user-id", "control-user", "--json"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={**env, "CAIRNLY_RUNTIME_CLIENT_UID": name},
        )
        controllers.append(child)
        return child

    def collect(
        child: subprocess.Popen[str], timeout: float = CONTROLLER_TIMEOUT
    ) -> tuple[subprocess.CompletedProcess[str], dict[str, object]]:
        stdout, stderr = child.communicate(timeout=timeout)
        result = subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)
        if result.returncode and "remote-up" in child.args:
            # SSH retains its failure-on-stderr compatibility protocol.
            return result, json.loads(stderr.splitlines()[-1])
        return result, _parse_one_result(result)

    def run(name: str, *args: str) -> dict[str, object]:
        result, payload = collect(launch(name, *args))
        if result.returncode:
            from local_runtime.cli.runtime_logs import _redact_runtime_diagnostic

            diagnostics = []
            for root in (tmp_path / "logs", tmp_path / "runtime"):
                for path in sorted(root.rglob("*")):
                    if path.is_file() and (path.suffix == ".log" or path.name == "runtime.startup.json"):
                        tail = path.read_text(errors="replace")[-6000:]
                        diagnostics.append(f"{path.relative_to(tmp_path)}:\n{_redact_runtime_diagnostic(tail)}")
            raise AssertionError(f"{payload}\n{result.stderr}\n" + "\n".join(diagnostics))
        return payload

    try:
        first = launch("first", "ensure", "--timeout", STARTUP_TIMEOUT)
        second = launch("second", "remote-up", "--timeout", STARTUP_TIMEOUT)
        results = [("first", *collect(first)), ("second", *collect(second))]
        winners = [(name, payload) for name, result, payload in results if result.returncode == 0]
        assert len(winners) == 2, results
        winner, initial = winners[0]
        assert len({payload["pid"] for _, payload in winners}) == 1
        assert len({payload["token"] for _, payload in winners}) == 1
        assert sorted(payload["already_running"] for _, payload in winners) == [False, True]
        assert len(list((tmp_path / "runtime").rglob("runtime.lock"))) == 1
        assert initial["healthy"] is True
        initial_status = run(winner, "status")
        assert initial_status["ready"] is True and initial_status["pid"] == initial["pid"]
        initial_pid, initial_owner = initial["pid"], initial_status["storage_owner_id"]
        assert isinstance(initial_pid, int) and psutil.pid_exists(initial_pid)
        assert initial["token"]

        # Independent clients of the same configured instance converge on the
        # endpoint returned by the controller, including its transport token.
        same_first = launch(winner, "ensure", "--timeout", cli_timeout(10))
        same_second = launch(winner, "remote-up", "--timeout", cli_timeout(10))
        for controller in (same_first, same_second):
            result, reused = collect(controller)
            assert result.returncode == 0, result.stderr
            assert reused["already_running"] is True
            assert (reused["pid"], reused["token"]) == (initial_pid, initial["token"])
            if "remote-up" in controller.args:
                assert set(reused) == {"ok", "port", "pid", "version", "token", "healthy", "already_running"}
            else:
                assert reused["storage_owner_id"] == initial_owner

        status = run(winner, "status")
        assert status["running"] is True and status["healthy"] is True and status["ready"] is True
        assert status["storage_owner_id"] == initial_owner

        peer_name = "second" if winner == "first" else "first"
        # Client names do not create separate ownership of the same data.
        for command in (["ensure", "--timeout", cli_timeout(10)], ["remote-up", "--timeout", cli_timeout(10)]):
            result, reused = collect(launch(peer_name, *command))
            assert result.returncode == 0, (reused, result.stderr)
            assert reused["already_running"] and reused["pid"] == initial_pid

        restarted = run(winner, "restart", "--timeout", STARTUP_TIMEOUT)
        assert restarted["pid"] != initial_pid
        assert restarted["storage_owner_id"] != initial_owner
        assert restarted["already_running"] is False
        assert (
            not psutil.pid_exists(initial_pid)
            or psutil.Process(initial_pid).status() == psutil.STATUS_ZOMBIE
        )
        with httpx.Client(trust_env=False, timeout=3) as client:
            url = f"http://127.0.0.1:{restarted['port']}"
            health = client.get(url + "/health").json()
            assert health["pid"] == restarted["pid"]
            assert health["storage_owner_id"] == restarted["storage_owner_id"]
            assert client.get(url + "/ready").status_code == 200

        assert run(peer_name, "stop") == {"ok": True}
        stopped = run(winner, "status")
        assert stopped["running"] is False and stopped["ready"] is False
        assert run(winner, "stop") == {"ok": True}
        assert not list((tmp_path / "runtime").rglob("runtime.lock"))
    finally:
        for controller in controllers:
            if controller.poll() is None:
                controller.kill()
            controller.communicate(timeout=5)
        # Only processes with isolated lock paths and matching start times are
        # eligible for fallback cleanup if an assertion interrupts the CLI flow.
        for lock_path in (tmp_path / "runtime").rglob("runtime.lock"):
            try:
                lock = json.loads(lock_path.read_text())
                database = Path(lock["db_path"]).resolve()
                assert database.is_relative_to(tmp_path.resolve())
                process = psutil.Process(lock["pid"])
                if process.create_time() != lock.get("process_started_at"):
                    continue
                process.terminate()
                try:
                    process.wait(timeout=8)
                except psutil.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
            except (FileNotFoundError, KeyError, psutil.NoSuchProcess):
                pass
