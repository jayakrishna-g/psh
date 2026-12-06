"""The CLI must bound a stuck shutdown without releasing a live writer's lease."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time

import psutil
import pytest
from local_runtime.runtime.ownership import StorageOwnedError, StorageOwner

from tests.runtime._deadlines import budget, cli_timeout
from tests.runtime.test_daemon_control_e2e import CHILD, _parse_one_result


@pytest.mark.parametrize("subsystem", ["event_bus", "socketio"])
def test_cli_stops_cancellation_resistant_shutdown_before_reusing_storage(tmp_path, subsystem):
    env = {
        key: value
        for key, value in os.environ.items()
        if not (key.startswith("CAIRNLY_RUNTIME_") or key.startswith("PYAPP"))
    }
    env.update(
        {
            "DAEMON_CONTROL_TEST_ROOT": str(tmp_path),
            "DAEMON_TEST_STUCK_SHUTDOWN": subsystem,
            "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
            "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
            "CAIRNLY_RUNTIME_LOG_DIR": str(tmp_path / "logs"),
            "CAIRNLY_LOG_DIR": str(tmp_path / "app-logs"),
            "CAIRNLY_RUNTIME_CLIENT_UID": "shutdown-fault",
            "LOAD_INFRA_ENV": "0",
            "DEV_MODE": "true",
            "PYTHONUNBUFFERED": "1",
        }
    )
    children = []

    def launch(*args):
        child = subprocess.Popen(
            [sys.executable, str(CHILD), *args, "--user-id", "control-user", "--json"],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        children.append(child)
        return child

    collect_timeout = budget(45)

    def collect(child, timeout=collect_timeout):
        stdout, stderr = child.communicate(timeout=timeout)
        result = subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)
        payload = _parse_one_result(result)
        assert result.returncode == 0, f"{payload}\n{stderr}"
        return payload

    try:
        initial = collect(launch("ensure", "--timeout", cli_timeout(35)))
        old_process = psutil.Process(initial["pid"])
        old_started = old_process.create_time()
        started = time.monotonic()
        stopping = launch("stop")
        marker = tmp_path / "shutdown-blocked"
        while not marker.exists() and time.monotonic() - started < budget(10):
            assert stopping.poll() is None, "stop exited before entering the injected close"
            time.sleep(0.02)
        assert marker.read_text() == subsystem
        assert old_process.is_running() and old_process.create_time() == old_started
        root = tmp_path / "data/control-user"
        with pytest.raises(StorageOwnedError):
            with StorageOwner(data_root=root, database=root / "cairnly.db"):
                pytest.fail("a stuck writer released its storage lease before exiting")
        assert collect(stopping, timeout=budget(20)) == {"ok": True}
        assert time.monotonic() - started < budget(25)
        assert not old_process.is_running() or old_process.status() == psutil.STATUS_ZOMBIE
        with StorageOwner(data_root=root, database=root / "cairnly.db"):
            pass

        env.pop("DAEMON_TEST_STUCK_SHUTDOWN")
        restarted = collect(launch("ensure", "--timeout", cli_timeout(35)))
        assert restarted["ready"] is True
        assert restarted["storage_owner_id"] != initial["storage_owner_id"]
        assert collect(launch("stop")) == {"ok": True}
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)
        for lock_path in (tmp_path / "runtime").rglob("runtime.lock"):
            try:
                lock = json.loads(lock_path.read_text())
                assert os.path.commonpath([lock["db_path"], str(tmp_path)]) == str(tmp_path)
                process = psutil.Process(lock["pid"])
                if process.create_time() == lock.get("process_started_at"):
                    process.kill()
                    process.wait(timeout=5)
            except (FileNotFoundError, psutil.NoSuchProcess):
                pass
