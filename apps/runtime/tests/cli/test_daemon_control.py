"""Behavioral coverage for the CLI-owned local daemon transition."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import httpx2
import psutil
import pytest
from local_runtime.cli import (
    commands,
    daemon_ops,
    discovery,
    launching,
    lifecycle,
    lock_records,
    processes,
    remote_commands,
    stopping,
    upgrades,
)
from local_runtime.cli import probes as cli_probes
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version
from typer.testing import CliRunner


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> RuntimeSettings:
    # This fixture models recorded PIDs. Host process discovery is covered by
    # the legacy-discovery tests and real-process upgrade suites.
    monkeypatch.setattr(psutil, "process_iter", lambda: iter(()))
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(tmp_path / "logs"))
    return RuntimeSettings(
        _env_file=None,
        dev_mode=True,
        scope_user_id="control-user",
        default_cwd=tmp_path,
        db_path=tmp_path / "data/control-user/cairnly.db",
        lock_path=tmp_path / "runtime/runtime.lock",
        api_gateway_url="http://127.0.0.1:1",
        supabase_url="http://127.0.0.1:1",
    )


def _status(
    settings: RuntimeSettings, *, running: bool = True, **changes: object
) -> dict[str, object]:
    return {
        "running": running,
        "healthy": running,
        "pid": 4242 if running else None,
        "port": 5511 if running else None,
        "lock_path": str(settings.lock_path),
        "version": discovery.get_runtime_version(),
        "variant": discovery.VARIANT.get("variant", "prod"),
        "api_version": RUNTIME_API_VERSION,
        "storage_owner_id": "original-owner" if running else None,
        "token": "transport-token" if running else None,
        **changes,
    }


def _unexpected(*_args: object, **_kwargs: object) -> None:
    raise AssertionError("This operation must not stop or launch a daemon")


@pytest.mark.parametrize("ancestor,identity,source", [
    (True, True, "absent"), (False, True, "launch"),
    (True, None, "launch"), (True, False, "launch"),
])
def test_launch_redirector_is_ignored_only_for_verified_descendants(
    monkeypatch, settings, ancestor, identity, source,
):
    from local_runtime.runtime.ownership import StorageOwner

    launch_path = settings.lock_path.with_suffix(".launch.json")
    record = {"pid": 424242, "process_started_at": 123.0}
    monkeypatch.setattr(StorageOwner, "discover", lambda *a: None)
    monkeypatch.setattr(discovery, "_live_record", lambda path: record if path == launch_path else None)
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(pid=pid))
    monkeypatch.setattr(discovery, "recorded_process_matches", lambda *a: identity)
    monkeypatch.setattr(processes, "_is_descendant_process", lambda *a: ancestor)
    assert discovery._runtime_discovery(settings)[3] == source


def _reuse_only(monkeypatch: pytest.MonkeyPatch, current: dict[str, object]) -> None:
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: dict(current))
    monkeypatch.setattr(launching, "_launch_runtime", _unexpected)
    monkeypatch.setattr(stopping, "_stop_configured_runtime", _unexpected)
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (True, None))


def _one_json(stdout: str) -> dict[str, object]:
    lines = stdout.splitlines()
    assert len(lines) == 1, f"Expected one protocol result, got {stdout!r}"
    payload = json.loads(lines[0])
    assert isinstance(payload, dict)
    return payload


@pytest.mark.parametrize("command", ["ensure", "remote-up"])
@pytest.mark.parametrize("transition", ["recover", "disappear", "replace", "token", "peer"])
def test_start_commands_revalidate_recovering_and_changing_owners(monkeypatch, settings, command, transition):
    """Both public entry points must complete the same safe readiness transition."""
    current = _status(settings, healthy=transition != "recover")
    _reuse_only(monkeypatch, current)
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)
    clock = [0.0]
    probes = []
    launches = []
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    def sleep(seconds):
        clock[0] += seconds
        if transition == "recover":
            current["healthy"] = True

    def launch(*_args, **_kwargs):
        launches.append(True)
        current.update(_status(settings, pid=5252, port=6622, storage_owner_id="replacement"))
        return SimpleNamespace(poll=lambda: None)

    def ready(port):
        probes.append(port)
        if len(probes) == 1:
            if transition == "disappear":
                current.update(_status(settings, running=False))
                return False, None
            if transition in ("replace", "peer"):
                current.update(_status(settings, pid=5252, port=6622, storage_owner_id="replacement",
                                       shared_runtime=transition == "peer"))
            if transition == "token":
                current["token"] = "rotated-transport-token"
        return True, None

    monkeypatch.setattr(time, "sleep", sleep)
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: dict(current))
    monkeypatch.setattr(launching, "_launch_runtime", launch)
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", ready)
    result = CliRunner().invoke(commands.app, [command, "--json", "--timeout", "1"])
    if transition == "peer":
        assert result.exit_code != 0
        assert _one_json(result.stderr if command == "remote-up" else result.stdout)["error"] == "runtime_storage_owned"
    else:
        assert result.exit_code == 0, result.output
        payload = _one_json(result.stdout)
        assert payload["pid"] == current["pid"]
        assert payload["token"] == current["token"]
        assert payload["already_running"] is (transition != "disappear")
        assert len(probes) == (1 if transition == "recover" else 2)
    assert launches == ([True] if transition == "disappear" else [])


@pytest.mark.parametrize("command", ["ensure", "remote-up"])
@pytest.mark.parametrize("changes,code", [
    ({"token": None}, "transport_auth_required"),
    ({"version": "unknown-build"}, "runtime_identity_mismatch"),
    ({"version": "99.999.0-beta.1"}, "runtime_identity_mismatch"),
    ({"variant": "another-channel"}, "runtime_identity_mismatch"),
    ({"api_version": RUNTIME_API_VERSION + 1}, "runtime_identity_mismatch"),
])
def test_start_commands_refuse_unsafe_adoption_without_stopping(monkeypatch, settings, command, changes, code):
    _reuse_only(monkeypatch, _status(settings, **changes))
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)
    result = CliRunner().invoke(commands.app, [command, "--json", "--timeout", "1"])
    assert result.exit_code != 0
    assert _one_json(result.stderr if command == "remote-up" else result.stdout)["error"] == code


@pytest.mark.parametrize("command", ["ensure", "remote-up"])
@pytest.mark.parametrize("older_api", [False, True])
def test_start_commands_replace_verified_older_current_instance(monkeypatch, settings, command, older_api):
    for cli_module in (discovery, lifecycle, upgrades):
        monkeypatch.setattr(cli_module, "get_runtime_version", lambda: "26.909.0-beta.27")
    current = _status(settings, version="26.909.0-beta.27" if older_api else "26.909.0-beta.23",
                      api_version=RUNTIME_API_VERSION - 1 if older_api else RUNTIME_API_VERSION)
    _reuse_only(monkeypatch, current)
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)
    events = []

    def stop(_settings):
        events.append("stop")
        current.update(_status(settings, running=False))
        return True

    def launch(*_args, **_kwargs):
        assert not current["running"]
        events.append("launch")
        current.update(_status(settings, pid=5252))
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: dict(current))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", stop)
    monkeypatch.setattr(launching, "_launch_runtime", launch)
    result = CliRunner().invoke(commands.app, [command, "--json", "--timeout", "1"])
    assert result.exit_code == 0, result.output
    assert _one_json(result.stdout)["pid"] == 5252
    assert events == ["stop", "launch"]


@pytest.mark.parametrize("command", ["status", "stop", "ensure"])
@pytest.mark.parametrize("legacy", [False, True], ids=["current-lock", "shipped-legacy-lock"])
def test_reused_pid_record_is_retired_without_touching_the_process(monkeypatch, settings, command, legacy):
    import os
    from datetime import UTC, datetime

    import psutil
    from local_runtime.runtime import process_identity

    pid = os.getpid()
    settings.lock_path.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "pid": pid, "port": 5511, "process_started_at": psutil.Process().create_time() - 10,
        "process_start_marker": "previous-boot:123",
    }
    if legacy:
        # This PID represents an unrelated process. Coverage flags can contain
        # "local_runtime", which correctly makes real legacy discovery cautious.
        # Keep the represented argv explicit instead of depending on pytest's.
        actual_cmdline = psutil.Process.cmdline
        monkeypatch.setattr(psutil.Process, "cmdline", lambda process:
                            ["python", "-c", "pass"] if process.pid == pid else actual_cmdline(process))
        record = {
            "pid": pid, "port": 5511,
            "started_at": datetime.fromtimestamp(psutil.Process().create_time() - 60, UTC).isoformat(),
            "version": "26.710.0-beta.3", "client_id": "desktop",
            "client_uid": "old-profile", "token": "old-transport-token",
        }
    settings.lock_path.write_text(json.dumps(record))
    current_marker = "current-boot:456"

    def marker_for_pid(_pid):
        return current_marker

    # Patch both lookups: cli imported its writer helper directly, while
    # recorded_process_matches reads the helper in process_identity. Leaving
    # the writer native makes Linux publish a marker the mocked reader rejects.
    monkeypatch.setattr(process_identity, "process_start_marker", marker_for_pid)
    monkeypatch.setattr(lock_records, "process_start_marker", marker_for_pid)
    monkeypatch.setattr(psutil.Process, "terminate", _unexpected)
    monkeypatch.setattr(psutil.Process, "kill", _unexpected)
    monkeypatch.setattr(cli_probes, "_fetch_health", lambda port: None if port == 5511 else {
        "ok": True, "pid": pid, "version": get_runtime_version(),
        "variant": VARIANT.get("variant", "prod"), "api_version": RUNTIME_API_VERSION,
    })
    launches = []

    def launch(*_args, **_kwargs):
        launches.append(True)
        lock_records._write_lock(settings.lock_path, pid, 6622, token="fresh")
        assert lock_records._read_lock(settings.lock_path)["process_start_marker"] == current_marker
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(launching, "_launch_runtime", launch)
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda port: (True, None))
    if command == "status":
        assert discovery._runtime_status(settings)["running"] is False
        assert not settings.lock_path.exists()
    elif command == "stop":
        assert stopping._stop_existing(settings.lock_path)
        assert not settings.lock_path.exists()
    else:
        # This tests identity retirement, not ten-millisecond filesystem speed.
        result = lifecycle._ensure_runtime(settings, timeout_seconds=1)
        assert result["ready"] is True and result["token"] == "fresh"
        assert launches == [True]


@pytest.mark.parametrize("command", ["stop", "restart"])
def test_identity_refusal_returns_actionable_details_without_signalling(monkeypatch, settings, command):
    record = {"pid": 4242, "port": 5511, "process_started_at": "unreadable"}
    settings.lock_path.parent.mkdir(parents=True, exist_ok=True)
    settings.lock_path.write_text(json.dumps(record))
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: _status(settings, healthy=False))
    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: True)
    monkeypatch.setattr(cli_probes, "_fetch_health", lambda _port: None)
    monkeypatch.setattr(psutil, "Process", lambda _pid: SimpleNamespace(
        create_time=lambda: 456.0, terminate=_unexpected, kill=_unexpected,
    ))
    result = CliRunner().invoke(commands.app, [command, "--json"])
    assert result.exit_code != 0
    payload = _one_json(result.stdout)
    assert payload["error"] == "runtime_stop_failed"
    assert payload["details"] == {
        "reason": "identity_unverified", "pid": 4242, "lock_path": str(settings.lock_path),
    }
    assert json.loads(settings.lock_path.read_text()) == record


def test_ensure_cli_reuses_endpoint_and_keeps_operational_logs_off_stdout(monkeypatch, settings):
    current = _status(settings)
    _reuse_only(monkeypatch, current)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)

    def noisy_status(*_args, **_kwargs):
        print("Checking the configured daemon")
        return dict(current)

    monkeypatch.setattr(discovery, "_runtime_status", noisy_status)
    result = CliRunner().invoke(commands.app, ["ensure", "--json", "--user-id", "control-user"])

    assert result.exit_code == 0, result.output
    payload = _one_json(result.stdout)
    assert payload["ok"] is True and payload["ready"] is True
    assert payload["already_running"] is True
    assert payload["pid"] == 4242 and payload["token"] == "transport-token"
    assert "Checking the configured daemon" in result.stderr


@pytest.mark.parametrize("command", ["ensure", "remote-up"])
def test_unexpected_control_error_still_returns_one_safe_json_result(monkeypatch, settings, command):
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)

    def fail(*_args, **_kwargs):
        raise RuntimeError("private-credential-in-exception")

    monkeypatch.setattr(lifecycle, "_ensure_runtime", fail)
    result = CliRunner().invoke(commands.app, [command, "--json"])
    assert result.exit_code == 3
    assert _one_json(result.stderr if command == "remote-up" else result.stdout)["error"] == "runtime_control_failed"
    assert "private-credential" not in result.output


@pytest.mark.parametrize("restart", [False, True])
def test_ensure_launches_once_and_explicit_restart_waits_for_stop(monkeypatch, settings, restart):
    current = _status(settings, running=restart)
    events = []

    def stop(_settings):
        events.append("stop")
        current.update(_status(settings, running=False))
        return True

    def launch(_settings, *, reload):
        assert not current["running"]
        assert reload is False
        events.append("launch")
        current.update(_status(settings, pid=5252, port=6622, storage_owner_id="new-owner"))
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: dict(current))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", stop)
    monkeypatch.setattr(launching, "_launch_runtime", launch)
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (True, None))
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    result = CliRunner().invoke(commands.app, ["ensure", "--json", *(["--restart"] if restart else [])])

    assert result.exit_code == 0, result.output
    payload = _one_json(result.stdout)
    assert payload["pid"] == 5252 and payload["already_running"] is False
    assert events == (["stop", "launch"] if restart else ["launch"])


@pytest.mark.parametrize("conflict", ["shared_runtime", "storage_conflict"])
@pytest.mark.parametrize(
    "command", [["ensure", "--json"], ["ensure", "--restart", "--json"], ["stop", "--json"]]
)
def test_other_owner_rejected_before_any_stop_or_start(monkeypatch, settings, conflict, command):
    _reuse_only(monkeypatch, _status(settings, **{conflict: True}))
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)

    result = CliRunner().invoke(commands.app, command)

    assert result.exit_code != 0
    payload = _one_json(result.stdout)
    assert payload["ok"] is False and payload["error"] == "runtime_storage_owned"


@pytest.mark.parametrize(
    "code",
    [
        "migration_failed_terminal",
        "runtime_too_old_for_data",
        "runtime_storage_initialization_failed",
    ],
)
@pytest.mark.parametrize("command", ["ensure", "remote-up"])
def test_terminal_readiness_failure_retains_code_request_and_details(monkeypatch, settings, code, command):
    _reuse_only(monkeypatch, _status(settings))
    failure = {
        "ok": False,
        "error": code,
        "message": "The data was preserved; repair is required.",
        "retryable": False,
        "request_id": "readiness-request-42",
        "details": {"preserved_path": "/isolated/database.old", "step": "migration"},
    }
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (False, failure))
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)

    result = CliRunner().invoke(commands.app, [command, "--json"])

    assert result.exit_code != 0
    assert _one_json(result.stderr if command == "remote-up" else result.stdout) == failure


@pytest.mark.parametrize("healthy", [False, True])
def test_slow_live_daemon_times_out_without_termination(monkeypatch, settings, healthy):
    _reuse_only(monkeypatch, _status(settings, healthy=healthy))
    transient = {
        "ok": False,
        "error": "runtime_readiness_unavailable",
        "message": "Still starting",
        "retryable": True,
    }
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (False, transient))

    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        lifecycle._ensure_runtime(settings, timeout_seconds=0)

    assert error.value.payload["error"] == (
        "runtime_readiness_unavailable" if healthy else "runtime_start_timeout"
    )


def test_temporarily_unhealthy_live_daemon_is_reused_when_it_recovers(monkeypatch, settings):
    _reuse_only(monkeypatch, _status(settings))
    statuses = iter(
        [
            _status(settings, healthy=False),
            _status(settings, healthy=False),
            _status(settings),
            _status(settings),
        ]
    )
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: next(statuses))
    monkeypatch.setattr(time, "sleep", lambda _delay: None)

    result = lifecycle._ensure_runtime(settings)

    assert result["already_running"] is True and result["pid"] == 4242


@pytest.mark.parametrize("command", [["ensure", "--restart", "--json"], ["stop", "--json"]])
def test_failed_stop_is_one_structured_failure_and_never_starts(monkeypatch, settings, command):
    _reuse_only(monkeypatch, _status(settings))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", lambda _settings: False)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)

    result = CliRunner().invoke(commands.app, command)

    assert result.exit_code != 0
    assert _one_json(result.stdout)["error"] == "runtime_stop_failed"


def test_stop_cli_emits_only_result_after_graceful_stop_messages(monkeypatch, settings):
    _reuse_only(monkeypatch, _status(settings))
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)

    def stop(_settings):
        print("Stopping existing daemon (PID 4242)...")
        return True

    monkeypatch.setattr(stopping, "_stop_configured_runtime", stop)
    result = CliRunner().invoke(commands.app, ["stop", "--json"])

    assert result.exit_code == 0
    assert _one_json(result.stdout) == {"ok": True}
    assert "Stopping existing daemon" in result.stderr


@pytest.mark.parametrize("next_owner", ["peer", "replacement"])
def test_owner_change_during_readiness_is_revalidated(monkeypatch, settings, next_owner):
    _reuse_only(monkeypatch, _status(settings))
    replacement = _status(
        settings,
        pid=5252,
        port=6622,
        storage_owner_id="replacement-owner",
        shared_runtime=next_owner == "peer",
    )
    statuses = iter([_status(settings), _status(settings), replacement, replacement, replacement])
    probed_ports = []
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: next(statuses))
    monkeypatch.setattr(time, "sleep", lambda _delay: None)

    def readiness(port):
        probed_ports.append(port)
        return True, None

    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", readiness)
    if next_owner == "peer":
        with pytest.raises(daemon_ops.DaemonCommandError) as error:
            lifecycle._ensure_runtime(settings)
        assert error.value.payload["error"] == "runtime_storage_owned"
        assert probed_ports == [5511]
    else:
        result = lifecycle._ensure_runtime(settings)
        assert result["storage_owner_id"] == "replacement-owner"
        assert result["pid"] == 5252
        assert probed_ports == [5511, 6622]


def test_new_owner_after_stopping_prevents_launch(monkeypatch, settings):
    _reuse_only(monkeypatch, _status(settings))
    statuses = iter(
        [_status(settings), _status(settings, shared_runtime=True, storage_owner_id="peer")]
    )
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: next(statuses))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", lambda _settings: True)

    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        lifecycle._ensure_runtime(settings, restart=True)

    assert error.value.payload["error"] == "runtime_storage_owned"


def test_process_still_alive_after_stop_prevents_second_launch(monkeypatch, settings):
    _reuse_only(monkeypatch, _status(settings))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", lambda _settings: True)

    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        lifecycle._ensure_runtime(settings, restart=True)

    assert error.value.payload["error"] == "runtime_stop_failed"


def test_spawn_exit_returns_failure_instead_of_readiness(monkeypatch, settings):
    monkeypatch.setattr(
        discovery, "_runtime_status", lambda *_args, **_kwargs: _status(settings, running=False)
    )
    monkeypatch.setattr(stopping, "_stop_configured_runtime", _unexpected)
    monkeypatch.setattr(
        launching, "_launch_runtime", lambda *_args, **_kwargs: SimpleNamespace(poll=lambda: 3)
    )

    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        lifecycle._ensure_runtime(settings)

    assert error.value.payload["error"] == "runtime_start_failed"


@pytest.mark.parametrize("healthy", [False, True], ids=["temporary-storage-owner", "daemon"])
@pytest.mark.parametrize("replacement_exits", [False, True])
def test_ensure_launches_once_when_reused_owner_disappears(monkeypatch, settings, healthy, replacement_exits):
    current = _status(settings, healthy=healthy)
    clock = [0.0]
    launches = []
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    def sleep(seconds):
        clock[0] += seconds
        if not launches:
            current.update(_status(settings, running=False))

    def launch(*_args, **_kwargs):
        launches.append(True)
        if not replacement_exits:
            current.update(_status(settings, pid=5252, port=6622, storage_owner_id="replacement"))
        return SimpleNamespace(poll=lambda: 3 if replacement_exits else None)

    monkeypatch.setattr(time, "sleep", sleep)
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: dict(current))
    monkeypatch.setattr(stopping, "_stop_configured_runtime", _unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", launch)
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (bool(launches), None))
    if replacement_exits:
        with pytest.raises(daemon_ops.DaemonCommandError) as error:
            lifecycle._ensure_runtime(settings)
        assert error.value.payload["error"] == "runtime_start_failed"
    else:
        result = lifecycle._ensure_runtime(settings)
        assert result["ready"] is True and result["already_running"] is False
        assert result["pid"] == 5252
    assert launches == [True]
    assert clock[0] < 1, "a disappeared owner must not consume the eight-minute deadline"


@pytest.mark.parametrize("healthy", [False, True])
def test_status_json_reports_readiness_connectivity_and_failure(monkeypatch, settings, healthy):
    settings.lock_path.parent.mkdir(parents=True, exist_ok=True)
    settings.lock_path.write_text(
        json.dumps({"pid": 4242, "port": 5511, "token": "transport-token"})
    )
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: True)
    connectivity = {"effective": {"internet": "unreachable"}}
    health = {"ok": True, "pid": 4242, "gateway_reachable": False, "connectivity": connectivity}
    monkeypatch.setattr(cli_probes, "_fetch_health", lambda _port: health if healthy else None)
    readiness = {
        "ok": False,
        "error": "migration_failed_terminal",
        "message": "Database migration failed",
        "retryable": False,
    }
    monkeypatch.setattr(cli_probes, "_fetch_runtime_readiness", lambda _port: (False, readiness))

    result = CliRunner().invoke(commands.app, ["status", "--json"])

    assert result.exit_code == 0
    payload = _one_json(result.stdout)
    assert payload["running"] is True and payload["healthy"] is healthy
    assert payload["ready"] is False
    if healthy:
        assert payload["ready_error"] == readiness
        assert payload["connectivity"] == connectivity
        assert payload["gateway_reachable"] is False


def test_readiness_http_error_normalization_preserves_terminal_envelope(monkeypatch):
    def get(*_args, **_kwargs):
        return httpx2.Response(
            503,
            json={
                "code": "migration_failed_terminal",
                "message": "Preserved original database",
                "request_id": "terminal-request",
                "details": {"can_rebuild": True},
            },
        )

    monkeypatch.setattr(httpx2.Client, "get", lambda _self, *args, **kwargs: get(*args, **kwargs))
    ready, failure = cli_probes._fetch_runtime_readiness(5511)

    assert ready is False
    assert failure == {
        "ok": False,
        "error": "migration_failed_terminal",
        "message": "Preserved original database",
        "retryable": False,
        "request_id": "terminal-request",
        "details": {"can_rebuild": True},
    }


def test_reload_launch_hands_user_scope_and_transport_auth_to_worker_factory(monkeypatch, settings):
    from local_runtime import main as runtime_main

    spawned = {}
    child = type("Child", (), {"pid": 987654321})()
    monkeypatch.setattr(launching, "_runtime_command_args", lambda **_kwargs: ["isolated-runtime"])

    def popen(command, **kwargs):
        spawned.update(command=command, **kwargs)
        return child

    monkeypatch.setattr(subprocess, "Popen", popen)
    assert launching._launch_runtime(settings, reload=True) is child
    assert spawned["command"] == [
        "isolated-runtime",
        "serve",
        "--require-auth",
        "--user-id",
        "control-user",
        "--reload",
    ]
    assert spawned["env"]["SCOPE_USER_ID"] == "control-user"

    # Uvicorn's reload factory reconstructs settings instead of receiving the
    # supervisor's settings object. Exercise the inherited environment field.
    monkeypatch.setenv("SCOPE_USER_ID", spawned["env"]["SCOPE_USER_ID"])
    worker_settings = RuntimeSettings(
        _env_file=None,
        dev_mode=True,
        lock_path=settings.lock_path,
        db_path=settings.db_path,
        default_cwd=settings.default_cwd,
    )
    settings.lock_path.parent.mkdir(parents=True, exist_ok=True)
    settings.lock_path.write_text(json.dumps({"reload": True, "token": "reload-transport-secret", "port": 54321}))
    monkeypatch.setattr(runtime_main, "get_settings", lambda: worker_settings)
    created = {}
    app = object()

    def create_runtime_app(passed_settings, *, auth_token, runtime_port):
        created.update(settings=passed_settings, auth_token=auth_token, runtime_port=runtime_port)
        return app

    monkeypatch.setattr(runtime_main, "create_runtime_app", create_runtime_app)
    assert runtime_main.create_dev_app() is app
    assert created["settings"].scope_user_id == "control-user"
    assert created["settings"].resolved_data_dir == settings.resolved_data_dir
    assert created["auth_token"] == "reload-transport-secret"
    assert created["runtime_port"] == 54321


def test_managed_worker_uses_the_launching_interpreter_even_with_another_runtime_on_path(monkeypatch):
    monkeypatch.setenv("CAIRNLY_RUNTIME_COMMAND_PATH", "/other-channel/runtime")
    monkeypatch.setattr(shutil, "which", lambda _name: "/other-version/cairnly-local-runtime")
    monkeypatch.delenv("PYAPP", raising=False)
    assert launching._runtime_command_args(current_interpreter=True) == [sys.executable, "-P", "-s", "-m", "local_runtime"]


def test_status_never_reports_another_instances_owner_as_our_ready_endpoint(monkeypatch, settings):
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_args, **_kwargs: _status(settings, ready=True, shared_runtime=True))
    result = CliRunner().invoke(commands.app, ["status", "--json"])
    payload = _one_json(result.stdout)
    assert result.exit_code == 0
    assert payload["running"] is True and payload["ready"] is False
    assert payload["ready_error"]["error"] == "runtime_storage_owned"


@pytest.mark.parametrize(("phase", "expected"), [
    ("initializing", 120), ("migrating", 480),
    ("initializing_services", 120), ("waiting_for_health", 30),
    ("opening_storage", 120), ("recovering_scratchpad", 120), ("recovering_prompts", 120),
])
def test_status_uses_each_phase_expectation_without_declaring_the_worker_dead(monkeypatch, settings, phase, expected):
    import os

    from local_runtime.runtime import startup

    lock_records._write_lock(settings.lock_path, os.getpid(), 54321)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kwargs: settings)
    monkeypatch.setattr(cli_probes, "_fetch_health", lambda *args, **kwargs: None)
    clock = [1000.0]
    monkeypatch.setattr(startup.time, "time", lambda: clock[0])
    startup.publish_startup_phase(settings, phase)

    for elapsed, delayed in [(expected - 1, False), (expected + 1, True)]:
        clock[0] = 1000.0 + elapsed
        result = CliRunner().invoke(commands.app, ["status", "--json"])
        assert result.exit_code == 0, result.output
        status = json.loads(result.stdout)
        assert status["running"] is True
        assert status["startup"] == {"phase": phase, "elapsed_seconds": elapsed,
                                     "expected_seconds": expected, "delayed": delayed}


@pytest.mark.parametrize("progress", ["[]", "{", '{"pid": 1, "phase": "migrating"}'])
def test_malformed_progress_does_not_break_daemon_discovery(monkeypatch, settings, progress):
    import os

    lock_records._write_lock(settings.lock_path, os.getpid(), 54321)
    settings.lock_path.with_suffix(".startup.json").write_text(progress)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kwargs: settings)
    monkeypatch.setattr(cli_probes, "_fetch_health", lambda *args, **kwargs: None)
    result = CliRunner().invoke(commands.app, ["status", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["running"] is True


@pytest.mark.parametrize("lock_scope", ["data", "instance"])
def test_startup_observation_reports_busy_operation_without_waiting_or_launching(
    monkeypatch, settings, lock_scope
):
    from filelock import FileLock

    path = (settings.resolved_data_dir / ".runtime-control.lock" if lock_scope == "data"
            else settings.lock_path.with_suffix(".control.lock"))
    path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kwargs: settings)
    monkeypatch.setattr(subprocess, "Popen", _unexpected)
    monkeypatch.setattr(httpx2.Client, "get", _unexpected)
    with FileLock(path):
        result = CliRunner().invoke(commands.app, ["status", "--startup", "--json"])
    assert result.exit_code == 0, result.output
    payload = _one_json(result.stdout)
    assert payload["ok"] is True and payload["pending"] is True
    assert payload["startup"]["phase"] == "waiting_for_operation"
    assert not settings.lock_path.exists()


@pytest.mark.parametrize("watch", [False, True], ids=["single", "watch"])
@pytest.mark.parametrize("readiness", ["ready", "unavailable", "terminal", "unsupported"])
def test_startup_observation_preserves_readiness_outcome_without_changing_owner(
    monkeypatch, settings, watch, readiness
):
    import os

    lock_records._write_lock(settings.lock_path, os.getpid(), 54321)
    original_record = settings.lock_path.read_bytes()
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kwargs: settings)
    monkeypatch.setattr(subprocess, "Popen", _unexpected)
    monkeypatch.setattr(psutil.Process, "terminate", _unexpected)
    monkeypatch.setattr(psutil.Process, "kill", _unexpected)
    requests = []

    def get(_client, url, **kwargs):
        requests.append(url)
        if url == "http://127.0.0.1:54321/health":
            return httpx2.Response(200, json={"ok": True, "pid": os.getpid()})
        assert url == "http://127.0.0.1:54321/ready"
        if readiness == "unavailable":
            raise httpx2.ConnectError("worker is still initializing")
        if readiness == "terminal":
            return httpx2.Response(503, json={
                "code": "migration_failed_terminal", "message": "Original database preserved",
                "retryable": False, "request_id": "startup-request", "details": {"can_rebuild": True},
            })
        return httpx2.Response(200 if readiness == "ready" else 404, json={})

    monkeypatch.setattr(httpx2.Client, "get", get)
    args = ["status", "--startup", "--json"] + (["--watch"] if watch else [])
    result = CliRunner().invoke(commands.app, args, input="\n" if watch else None)
    assert result.exit_code == 0, result.output
    payload = _one_json(result.stdout)
    assert payload["running"] is True
    assert payload["ready"] is (readiness == "ready")
    if readiness in {"terminal", "unsupported"}:
        assert payload["ok"] is False
        assert payload["retryable"] is False
        assert payload["error"] == ("migration_failed_terminal" if readiness == "terminal"
                                    else "runtime_readiness_unsupported")
        if readiness == "terminal":
            assert payload["message"] == "Original database preserved"
            assert payload["request_id"] == "startup-request"
            assert payload["details"] == {"can_rebuild": True}
    else:
        assert payload["ok"] is True
        assert payload["pending"] is (readiness == "unavailable")
    assert requests == ["http://127.0.0.1:54321/health", "http://127.0.0.1:54321/ready"]
    assert settings.lock_path.read_bytes() == original_record
