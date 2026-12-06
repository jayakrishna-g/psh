"""Late startup must remain recoverable without launching another worker."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import psutil

from tests.runtime._deadlines import budget, cli_timeout

CHILD = Path(__file__).with_name("_daemon_control_process.py")


def test_slow_worker_before_lock_is_reused_after_foreground_deadline(tmp_path):
    gate = tmp_path / "start"
    env = {**os.environ, "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
           "CAIRNLY_DATA_DIR": str(tmp_path / "data"), "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
           "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"), "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
           "DAEMON_TEST_START_GATE": str(gate), "LOAD_INFRA_ENV": "0", "DEV_MODE": "true"}

    def run(*args):
        result = subprocess.run([sys.executable, str(CHILD), *args, "--json"],
                                env=env, capture_output=True, text=True, timeout=budget(45))
        payload = json.loads(result.stdout)
        assert result.returncode == 0, payload
        return payload

    try:
        pending = run("ensure", "--allow-pending", "--timeout", cli_timeout(15))
        assert pending["pending"] is True
        assert pending["ready"] is False
        assert pending["startup"]["phase"] == "waiting_for_process"
        assert psutil.pid_exists(pending["pid"])
        again = run("ensure", "--allow-pending", "--timeout", cli_timeout(15))
        assert again["pending"] is True
        assert again["pid"] == pending["pid"]
        gate.touch()
        ready = run("ensure", "--timeout", cli_timeout(30))
        assert ready["ready"] is True
        assert (ready["pid"] == pending["pid"]
                or pending["pid"] in {p.pid for p in psutil.Process(ready["pid"]).parents()})
        assert ready["token"]
        assert run("stop") == {"ok": True}
        assert run("status")["running"] is False
    finally:
        gate.touch()
        subprocess.run([sys.executable, str(CHILD), "stop", "--json"],
                       env=env, capture_output=True, timeout=budget(30))


def test_read_only_observer_reports_exit_and_stop_can_cancel_before_port_publication(tmp_path):
    gate = tmp_path / "start"
    env = {**os.environ, "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
           "CAIRNLY_DATA_DIR": str(tmp_path / "data"), "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
           "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"), "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
           "DAEMON_TEST_START_GATE": str(gate), "DAEMON_TEST_EXIT_BEFORE_START": "1",
           "LOAD_INFRA_ENV": "0", "DEV_MODE": "true"}

    def run(*args):
        result = subprocess.run([sys.executable, str(CHILD), *args, "--json"],
                                env=env, capture_output=True, text=True, timeout=budget(30))
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    try:
        pending = run("ensure", "--allow-pending", "--timeout", cli_timeout(15))
        assert run("status", "--startup")["pending"] is True
        # Wait for the actual interpreter, which is a child of the virtualenv
        # redirector on Windows. An absent launch receipt alone is not proof
        # that cancellation stopped the interpreter waiting behind this gate.
        waiting = Path(str(gate) + ".waiting")
        deadline = time.monotonic() + budget(15)
        while not waiting.exists():
            assert time.monotonic() < deadline, "interpreter did not reach the startup gate"
            time.sleep(0.05)
        interpreter = psutil.Process(int(waiting.read_text()))
        assert run("stop") == {"ok": True}
        assert not interpreter.is_running() or interpreter.status() == psutil.STATUS_ZOMBIE
        assert run("status")["running"] is False
        assert run("status", "--startup")["error"] == "runtime_start_failed"
        # A fresh attempt may launch; passive observation never does.
        again = run("ensure", "--allow-pending", "--timeout", cli_timeout(15))
        assert again["pid"] != pending["pid"]
        gate.touch()
        deadline = time.monotonic() + budget(10)
        while (result := run("status", "--startup")).get("pending"):
            assert time.monotonic() < deadline, result
        assert result["error"] == "runtime_start_failed"
        assert run("status")["running"] is False
    finally:
        gate.touch()
        subprocess.run([sys.executable, str(CHILD), "stop", "--json"],
                       env=env, capture_output=True, timeout=budget(30))
