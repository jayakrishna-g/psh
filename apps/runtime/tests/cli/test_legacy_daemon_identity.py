"""Legacy shutdown must recover a real Runtime without trusting a bare PID."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import httpx2
import psutil
import pytest
from local_runtime.cli import daemon_ops, probes, processes, stopping


@pytest.fixture
def legacy(monkeypatch, tmp_path):
    path = tmp_path / "runtime.lock"
    state = {
        "alive": True, "signals": [], "created": 123.0,
        "command": ["/python/bin/python3", "-I", "-m", "local_runtime", "serve", "--user-id", "user-1"],
    }
    record = {
        "pid": 8888, "port": 6300, "scope_user_id": "user-1",
        "started_at": datetime.fromtimestamp(124, UTC).isoformat(),
    }

    class Process:
        def __init__(self, pid):
            self.pid = pid

        def create_time(self):
            return state["created"]

        def cmdline(self):
            if state.get("access_denied"):
                raise psutil.AccessDenied(self.pid)
            return state["command"]

        def terminate(self):
            state["signals"].append("terminate")
            state["alive"] = False

        def kill(self):
            pytest.fail("cooperative legacy daemon should not require force kill")

    monkeypatch.setattr(psutil, "Process", Process)
    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: state["alive"])
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: None)
    monkeypatch.setattr(processes, "_wait_for_exit", lambda *_args: not state["alive"])
    return path, record, state


@pytest.mark.parametrize("prefix", [
    ["/bin/python3", "-m", "local_runtime"],
    ["/bin/python3", "-I", "-m", "local_runtime"],
    ["C:\\Python\\python.exe", "-I", "-m", "local_runtime"],
    ["/bin/python3", "-u", "-m", "local_runtime.__main__"],
    ["/bin/python3", "/bin/cairnly-local-runtime-beta"],
    ["/bin/cairnly-local-runtime"],
])
def test_stop_recovers_verified_legacy_daemon_without_health(legacy, prefix):
    path, record, state = legacy
    state["command"] = [*prefix, "serve", "--print-port-and-detach", "--user-id", "user-1"]
    path.write_text(json.dumps(record))
    assert stopping._stop_existing(path) is True
    assert state["signals"] == ["terminate"] and not path.exists()


@pytest.mark.parametrize("case", [
    "missing_time", "malformed_time", "naive_time", "future_time", "later_runtime_birth",
    "other_program", "embedded_module_text", "other_module", "not_serving",
    "other_scope", "access_denied", "malformed_exact_time", "null_exact_time",
])
def test_stop_refuses_ambiguous_legacy_identity(legacy, case):
    path, record, state = legacy
    if case == "missing_time":
        record.pop("started_at")
    elif case == "malformed_time":
        record["started_at"] = "invalid"
    elif case == "naive_time":
        record["started_at"] = "2026-09-08T18:27:37"
    elif case == "future_time":
        record["started_at"] = (datetime.now(UTC) + timedelta(days=1)).isoformat()
    elif case == "later_runtime_birth":
        state["created"] = 125.0
    elif case == "other_program":
        state["command"] = ["/bin/not-runtime", "serve"]
    elif case == "embedded_module_text":
        state["command"] = ["/bin/python3", "-c", "pass", "-m", "local_runtime", "serve"]
    elif case == "other_module":
        state["command"][3] = "other_module"
    elif case == "not_serving":
        state["command"][4] = "status"
    elif case == "other_scope":
        state["command"][-1] = "other-user"
    elif case == "access_denied":
        state["access_denied"] = True
    elif case == "malformed_exact_time":
        record["process_started_at"] = "invalid"
    else:
        record["process_started_at"] = None
    path.write_text(json.dumps(record))
    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        stopping._stop_existing(path)
    assert error.value.payload["details"]["reason"] == "identity_unverified"
    assert state["signals"] == [] and json.loads(path.read_text()) == record


def test_healthy_daemon_shutdown_does_not_signal_a_pid_reused_during_grace(monkeypatch, tmp_path):
    path = tmp_path / "runtime.lock"
    path.write_text(json.dumps({"pid": 8888, "port": 6300, "process_started_at": 123.0, "process_start_marker": "original"}))
    reused = False

    class Process:
        def __init__(self, _pid):
            self.pid = _pid
            self.original = not reused

        def create_time(self):
            return 123.0 if self.original else 456.0

        def terminate(self):
            assert self.original, "must never signal the process that reused the PID"
            raise psutil.NoSuchProcess(8888)

        def kill(self):
            pytest.fail("the original daemon has exited")

    def wait_for_exit(*_args):
        nonlocal reused
        reused = True
        return False  # Bare PID polling now sees the unrelated replacement.

    from local_runtime.runtime import process_identity

    monkeypatch.setattr(process_identity, "process_start_marker", lambda pid: "replacement" if reused else "original")
    monkeypatch.setattr(psutil, "Process", Process)
    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: True)
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: {"ok": True, "pid": 8888})
    monkeypatch.setattr(httpx2, "post", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(processes, "_wait_for_exit", wait_for_exit)
    assert stopping._stop_existing(path) is True
    assert not path.exists()
