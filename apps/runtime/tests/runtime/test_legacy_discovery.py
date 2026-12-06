"""Refuse unverified pre-lease processes before signalling or opening storage."""

from __future__ import annotations

import sys
import time
from pathlib import Path
from types import SimpleNamespace

import psutil
import pytest
from local_runtime.cli import (
    commands,
    daemon_ops,
    discovery,
    launching,
    probes,
    processes,
    remote_commands,
    stopping,
    upgrades,
)
from local_runtime.runtime import legacy_discovery, process_identity
from local_runtime.runtime.ownership import StorageOwnedError, assert_no_legacy_writer
from local_runtime.settings import RuntimeSettings, runtime_instance_log_id
from local_runtime.version import RUNTIME_API_VERSION
from typer.testing import CliRunner


@pytest.fixture
def legacy(monkeypatch, tmp_path):
    for key in ("CAIRNLY_RUNTIME_INSTANCE_DIR", "CAIRNLY_RUNTIME_LOG_ID", "DB_PATH"):
        monkeypatch.delenv(key, raising=False)
    for key, value in {
        "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
        "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
        "CAIRNLY_LOG_DIR": str(tmp_path / "logs"),
        "CAIRNLY_RUNTIME_CLIENT_ID": "desktop",
        "CAIRNLY_RUNTIME_INSTANCE": "desktop",
        "CAIRNLY_RUNTIME_CLIENT_UID": "test-profile",
        "CAIRNLY_RUNTIME_VERSION": "26.910.0",
    }.items():
        monkeypatch.setenv(key, value)
    for cli_module in (discovery, upgrades):
        monkeypatch.setattr(cli_module, "get_runtime_version", lambda: "26.910.0")
    for cli_module in (discovery, upgrades):
        monkeypatch.setattr(cli_module, "VARIANT", {"variant": "prod"})
    settings = RuntimeSettings(_env_file=None, dev_mode=True, scope_user_id=None)
    instance = runtime_instance_log_id(runtime_version="26.903.3")
    environment = {
        "CAIRNLY_DATA_DIR": str(tmp_path / "data"),
        "CAIRNLY_RUNTIME_HOME": str(tmp_path / "runtime"),
        "CAIRNLY_RUNTIME_VERSION": "26.903.3",
        "CAIRNLY_RUNTIME_CLIENT_ID": "desktop",
        "CAIRNLY_RUNTIME_CLIENT_UID": "test-profile",
        "CAIRNLY_RUNTIME_INSTANCE_ID": instance,
        "CAIRNLY_RUNTIME_INSTANCE_DIR": str(tmp_path / "runtime/instances" / instance),
    }
    command = [sys.executable, "-m", "local_runtime", "serve", "--require-auth"]
    health = {
        "ok": True,
        "pid": 987654,
        "version": "26.903.3",
        "variant": "prod",
        "scope_user_id": None,
        "api_version": RUNTIME_API_VERSION,
    }
    started = time.time() - 60
    process = SimpleNamespace(
        pid=987654,
        is_running=lambda: True,
        exe=lambda: sys.executable,
        status=lambda: psutil.STATUS_RUNNING,
        cmdline=lambda: command,
        create_time=lambda: started,
        environ=lambda: environment,
        open_files=lambda: [SimpleNamespace(path=str(settings.db_path))],
        children=lambda **_: [],
        net_connections=lambda **_: [
            SimpleNamespace(
                status=psutil.CONN_LISTEN, laddr=SimpleNamespace(ip="127.0.0.1", port=51234)
            )
        ],
    )
    monkeypatch.setattr(legacy_discovery.psutil, "process_iter", lambda: iter([process]))
    def marker(pid):
        return f"synthetic:{process.create_time()}"

    monkeypatch.setattr(legacy_discovery, "process_start_marker", marker)
    monkeypatch.setattr(process_identity, "process_start_marker", marker)
    monkeypatch.setattr(psutil, "Process", lambda _: process)
    monkeypatch.setattr(probes, "_fetch_health", lambda *_: health)
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_: settings)
    return settings, process, environment, command, health


def unexpected(*args, **kwargs):
    pytest.fail("Unverified discovery must not signal or launch a process")


@pytest.mark.parametrize("evidence", ["open-database", "recorded-worker", "different-command", "different-database", "reused-child", "fake-executable", "unobserved-child"])
def test_launch_wrapper_requires_verified_serving_descendant(legacy, monkeypatch, evidence):
    settings, process, _, command, _ = legacy
    process.open_files = lambda: []
    worker = SimpleNamespace(
        pid=process.pid + 1, create_time=process.create_time,
        is_running=lambda: True, status=lambda: psutil.STATUS_RUNNING,
        environ=process.environ, children=lambda **_: [],
        exe=lambda: "unrelated.exe" if evidence == "fake-executable" else sys.executable,
        cmdline=lambda: command if evidence != "different-command" else [sys.executable, "other.py"],
        open_files=lambda: [SimpleNamespace(path=str(settings.db_path if evidence in {"open-database", "reused-child", "fake-executable", "unobserved-child"} else settings.db_path.with_name("other.db")))],
    )
    process.children = lambda **_: [worker]
    monkeypatch.setattr(legacy_discovery.psutil, "process_iter", lambda: iter([process] if evidence == "unobserved-child" else [process, worker]))
    monkeypatch.setattr(psutil, "Process", lambda pid: worker if pid == worker.pid else process)
    monkeypatch.setattr(legacy_discovery, "recorded_process_matches", lambda proc, _: False if evidence == "reused-child" and proc is worker else True)
    if evidence == "recorded-worker":
        from local_runtime.runtime.ownership import StorageOwner
        monkeypatch.setattr(StorageOwner, "discover", lambda *_: {"pid": worker.pid, "process_started_at": worker.create_time()})
    if evidence == "open-database":
        assert [record["pid"] for record in legacy_discovery.unrecorded_runtime_processes(settings)] == [worker.pid]
    elif evidence == "recorded-worker":
        assert legacy_discovery.unrecorded_runtime_processes(settings) == []
    else:
        with pytest.raises(legacy_discovery.LegacyDiscoveryError, match="previous Runtime"):
            legacy_discovery.unrecorded_runtime_processes(settings)


def test_discovery_does_not_skip_owner_when_wall_clock_float_rounds_down(legacy, monkeypatch):
    from datetime import UTC, datetime

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 9, 16, 10, 59, 46, 56689, tzinfo=UTC)

    _, process, _, _, health = legacy
    process.create_time = lambda: 1789556300.0
    monkeypatch.setattr(stopping, "datetime", Clock)
    monkeypatch.setattr(legacy_discovery, "datetime", Clock)
    monkeypatch.setattr(time, "time", lambda: 1789556386.0566888)
    health["scope_user_id"] = "another-user"
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "legacy_health_unverified" in result.stdout
    assert stopping._legacy_runtime_process_matches(process, {
        "started_at": "2026-09-16T10:59:46.056690+00:00", "scope_user_id": None,
    }) is False  # An actually future publication is still rejected.


@pytest.mark.parametrize("identity", [True, False, None])
def test_pending_launch_receipt_accounts_for_redirector_without_database_handle(legacy, monkeypatch, identity):
    import json

    settings, process, _, _, _ = legacy
    process.open_files = lambda: []
    receipt = settings.lock_path.with_suffix(".launch.json")
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_text(json.dumps({"pid": process.pid, "process_started_at": process.create_time()}))
    monkeypatch.setattr(legacy_discovery, "recorded_process_matches", lambda *_: identity)
    if identity is not True:
        with pytest.raises(legacy_discovery.LegacyDiscoveryError, match="previous Runtime"):
            legacy_discovery.unrecorded_runtime_processes(settings)
    else:
        assert legacy_discovery.unrecorded_runtime_processes(settings) == []


@pytest.mark.parametrize("legacy_receipt", [False, True])
def test_launch_receipt_cannot_hide_a_serving_writer_after_instance_record_is_lost(legacy, legacy_receipt):
    import json

    settings, process, environment, _, _ = legacy
    receipt = Path(environment["CAIRNLY_RUNTIME_INSTANCE_DIR"]) / "runtime.launch.json"
    receipt.parent.mkdir(parents=True)
    record = {"pid": process.pid}
    if not legacy_receipt:
        record["process_started_at"] = process.create_time()
    receipt.write_text(json.dumps(record))
    found = legacy_discovery.unrecorded_runtime_processes(settings)
    assert [record["pid"] for record in found] == [process.pid]
    assert found[0]["db_path"] == str(settings.db_path.resolve())


@pytest.mark.parametrize("known_worker", [False, True])
def test_foreign_launch_receipt_requires_a_known_worker(legacy, monkeypatch, known_worker):
    import json

    settings, process, environment, _, _ = legacy
    process.open_files = lambda: []
    receipt = Path(environment["CAIRNLY_RUNTIME_INSTANCE_DIR"]) / "runtime.launch.json"
    receipt.parent.mkdir(parents=True)
    receipt.write_text(json.dumps({"pid": process.pid, "process_started_at": process.create_time(),
                                   "process_start_marker": legacy_discovery.process_start_marker(process.pid)}))
    if known_worker:
        worker = SimpleNamespace(pid=process.pid + 1, create_time=lambda: process.create_time() + 1)
        record = receipt.with_name("runtime.lock")
        record.write_text(json.dumps({"pid": worker.pid, "process_started_at": worker.create_time(),
                                     "db_path": str(settings.db_path)}))
        monkeypatch.setattr(psutil, "Process", lambda pid: worker if pid == worker.pid else process)
        monkeypatch.setattr(processes, "_is_descendant_process", lambda child, parent: (child, parent) == (worker.pid, process.pid))
        assert legacy_discovery.unrecorded_runtime_processes(settings) == []
        return
    # An idle old server may temporarily have no open DB handle. A receipt
    # from a different instance cannot prove that it is merely a redirector.
    with pytest.raises(legacy_discovery.LegacyDiscoveryError, match="previous Runtime"):
        legacy_discovery.unrecorded_runtime_processes(settings)


@pytest.mark.parametrize(
    "fault",
    [
        "client",
        "newer",
        "channel",
        "instance",
        "scope",
        "pid",
        "version",
        "api",
        "unreachable",
        "database",
        "environment",
        "reused",
        "reload",
    ],
)
def test_ensure_refuses_uncertain_legacy_owner_with_restart_recovery(monkeypatch, legacy, fault):
    settings, process, environment, command, health = legacy
    if fault == "client":
        environment["CAIRNLY_RUNTIME_CLIENT_UID"] = "another-profile"
    if fault == "newer":
        environment["CAIRNLY_RUNTIME_VERSION"] = "26.999.0"
    if fault == "channel":
        environment["CAIRNLY_RUNTIME_VERSION"] = "26.903.0-beta.1"
    if fault == "instance":
        environment["CAIRNLY_RUNTIME_INSTANCE_ID"] = "different"
    if fault == "scope":
        health["scope_user_id"] = "other-user"
    if fault == "pid":
        health["pid"] += 1
    if fault == "version":
        health["version"] = "26.903.2"
    if fault == "api":
        health["api_version"] += 1
    if fault == "unreachable":
        health.clear()
    if fault == "database":
        process.open_files = lambda: []
    if fault == "environment":

        def denied():
            raise psutil.AccessDenied(process.pid)

        process.environ = denied
    if fault == "reused":
        monkeypatch.setattr(upgrades, "recorded_process_matches", lambda *_: False)
    if fault == "reload":
        command.append("--reload")
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "restart_computer" in result.stdout
    assert not settings.db_path.exists()


@pytest.mark.parametrize("kind", ["argument-substring", "other-data", "zombie", "gone", "fake-executable"])
def test_unrelated_or_exited_process_is_not_a_legacy_owner(legacy, kind):
    settings, process, environment, command, health = legacy
    if kind == "argument-substring":
        command[:] = [sys.executable, "-c", 'print("local_runtime serve")']
    if kind == "other-data":
        environment["CAIRNLY_DATA_DIR"] += "-other"
    if kind == "fake-executable":
        process.exe = lambda: "/bin/unrelated-program"
    if kind == "zombie":
        process.status = lambda: psutil.STATUS_ZOMBIE
    if kind == "gone":

        def gone():
            raise psutil.NoSuchProcess(process.pid)

        process.exe = gone
    assert legacy_discovery.unrecorded_runtime_processes(settings) == []


@pytest.mark.parametrize("managed", [False, True])
def test_non_runtime_executable_is_skipped_before_reading_argv(legacy, managed):
    settings, process, environment, *_ = legacy
    home = Path(environment["CAIRNLY_RUNTIME_HOME"])
    process.exe = lambda: str(home / "toolchain/node") if managed else "/Applications/Other.app/Helper"

    def denied():
        raise psutil.AccessDenied(process.pid)

    process.cmdline = denied
    if managed:
        # Inside the installation, unreadable argv stays ambiguous.
        with pytest.raises(legacy_discovery.LegacyDiscoveryError, match="previous Runtime"):
            legacy_discovery.unrecorded_runtime_processes(settings)
    else:
        # Every other application is skipped on its executable alone: the
        # scan reads no status, argv or birth time for it.
        process.status = unexpected
        process.create_time = unexpected
        assert legacy_discovery.unrecorded_runtime_processes(settings) == []


def test_direct_serve_storage_guard_rejects_missing_legacy_record(legacy):
    settings, *_ = legacy
    with pytest.raises(StorageOwnedError):
        assert_no_legacy_writer(settings)


@pytest.mark.parametrize("inspection", ["cmdline", "environ", "open_files"])
def test_managed_process_inspection_denied_never_stops_or_launches(monkeypatch, legacy, inspection):
    settings, process, environment, *_ = legacy
    process.exe = lambda: str(Path(environment["CAIRNLY_RUNTIME_HOME"]) / "versions/old/python")

    def denied():
        raise psutil.AccessDenied(process.pid)

    setattr(process, inspection, denied)
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "process_access_denied" in result.stdout
    assert not settings.db_path.exists()


@pytest.mark.parametrize("path", [None, "relative/data"])
def test_managed_legacy_process_without_absolute_data_path_fails_closed(monkeypatch, legacy, path):
    settings, process, environment, *_ = legacy
    process.exe = lambda: str(Path(environment["CAIRNLY_RUNTIME_HOME"]) / "versions/old/python")
    environment.pop("CAIRNLY_DATA_DIR")
    if path is not None:
        environment["CAIRNLY_DATA_DIR"] = path
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "data_path_unverified" in result.stdout
    assert not settings.db_path.exists()


def test_legacy_discovery_keeps_scope_from_equals_argument(legacy):
    settings, _, environment, command, _ = legacy
    command.append("--user-id=alice")
    settings.scope_user_id = "alice"
    environment["DB_PATH"] = str(settings.db_path)
    records = legacy_discovery.unrecorded_runtime_processes(settings)
    assert len(records) == 1
    assert records[0]["scope_user_id"] == "alice"
    assert records[0]["data_root"] == str(Path(environment["CAIRNLY_DATA_DIR"]) / "alice")


@pytest.mark.parametrize("identity", ["verified", "reused-pid", "unrelated-parent"])
def test_reload_supervisor_requires_live_owner_identity_and_ancestry(monkeypatch, legacy, identity):
    from local_runtime.runtime.ownership import StorageOwner

    settings, process, _, command, _ = legacy
    command.append("--reload")
    process.open_files = lambda: []  # Only the worker opens persistent stores.
    supervisor = {"pid": process.pid, "process_started_at": process.create_time(),
                  "process_start_marker": legacy_discovery.process_start_marker(process.pid)}
    if identity == "reused-pid":
        supervisor["process_started_at"] -= 60
        supervisor["process_start_marker"] = "synthetic:previous-process"
    owner = {"pid": process.pid + 1, "supervisor": supervisor}
    monkeypatch.setattr(StorageOwner, "discover", lambda *_: owner)
    monkeypatch.setattr(processes, "_is_descendant_process", lambda *_: identity != "unrelated-parent")
    if identity == "verified":
        assert legacy_discovery.unrecorded_runtime_processes(settings) == []
    else:
        with pytest.raises(legacy_discovery.LegacyDiscoveryError, match="Restart your computer"):
            legacy_discovery.unrecorded_runtime_processes(settings)


def test_denied_legacy_shutdown_does_not_launch_replacement(monkeypatch, legacy):
    settings, *_ = legacy

    def denied(*args, **kwargs):
        raise daemon_ops.DaemonCommandError("runtime_stop_failed", "permission denied")

    monkeypatch.setattr(stopping, "_stop_existing", denied)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "restart_computer" in result.stdout
    assert not settings.db_path.exists()


def test_record_published_during_discovery_is_not_adopted(monkeypatch, legacy):
    import json

    settings, process, environment, command, health = legacy
    path = Path(environment["CAIRNLY_RUNTIME_INSTANCE_DIR"]) / "runtime.lock"

    def publish(_port):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"pid": process.pid, "version": "replacement"}))
        return health

    monkeypatch.setattr(probes, "_fetch_health", publish)
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0
    assert "runtime_upgrade_refused" in result.stdout
    assert json.loads(path.read_text())["version"] == "replacement"


@pytest.mark.parametrize("operation", ["ensure", "remote-up", "stage-auth"])
@pytest.mark.parametrize("fault", ["client", "scope", "unreachable"])
def test_default_ssh_refuses_ambiguous_owner_before_writing_auth(monkeypatch, legacy, operation, fault):
    from local_runtime.auth import facade
    from local_runtime.settings import runtime_install_root

    settings, process, environment, command, health = legacy
    for key in ("CAIRNLY_RUNTIME_CLIENT_UID", "CAIRNLY_RUNTIME_CLIENT_ID", "CAIRNLY_RUNTIME_INSTANCE"):
        monkeypatch.delenv(key, raising=False)
        environment.pop(key, None)
    environment.pop("CAIRNLY_RUNTIME_INSTANCE_ID")
    environment.pop("CAIRNLY_RUNTIME_INSTANCE_DIR")
    settings.scope_user_id = "ssh-user"
    settings.db_path = settings.resolved_data_dir / "cairnly.db"
    settings.lock_path = runtime_install_root() / "instances" / runtime_instance_log_id("ssh-user") / "runtime.lock"
    command.extend(["--user-id", "ssh-user"])
    health["scope_user_id"] = "ssh-user"
    if fault == "client":
        environment["CAIRNLY_RUNTIME_CLIENT_UID"] = "another-client"
    if fault == "scope":
        health["scope_user_id"] = "another-user"
    if fault == "unreachable":
        health.clear()
    monkeypatch.setattr(stopping, "_stop_existing", unexpected)
    monkeypatch.setattr(launching, "_launch_runtime", unexpected)
    monkeypatch.setattr(facade, "stage_scoped_auth_payload", unexpected)
    result = CliRunner().invoke(commands.app, [operation, "--user-id", "ssh-user", "--json"], input="synthetic-session")
    assert result.exit_code != 0
    assert "Restart your computer" in result.output
    assert not settings.db_path.exists()


def _serving_process(cmdline: list[str]):
    from types import SimpleNamespace

    return SimpleNamespace(create_time=lambda: 1_700_000_000.0, cmdline=lambda: cmdline)


_PUBLISHED_LOCK = {"started_at": "2023-11-14T22:14:00+00:00", "scope_user_id": "u1"}


@pytest.mark.parametrize("packaged", [True, False], ids=["packaged", "source"])
def test_legacy_matcher_recognises_the_current_worker_argv(monkeypatch, packaged):
    """The matcher must accept exactly what ``_runtime_interpreter_argv`` spawns,
    including ``-X utf8``, whose value is a separate argv token."""
    if packaged:
        monkeypatch.setenv("PYAPP", "1")
    else:
        monkeypatch.delenv("PYAPP", raising=False)
    argv = [*launching._runtime_interpreter_argv(), "serve", "--require-auth", "--user-id", "u1"]
    assert stopping._legacy_runtime_process_matches(_serving_process(argv), _PUBLISHED_LOCK) is True


@pytest.mark.parametrize(
    "flags",
    [["-X", "utf8"], ["-Xutf8"], ["-W", "ignore"], ["-I", "-X", "utf8", "-X", "dev"]],
    ids=["separate", "attached", "warning", "repeated"],
)
def test_legacy_matcher_skips_flags_that_take_a_value(flags):
    argv = ["/app/python3", *flags, "-m", "local_runtime", "serve", "--user-id", "u1"]
    assert stopping._legacy_runtime_process_matches(_serving_process(argv), _PUBLISHED_LOCK) is True


def test_legacy_matcher_still_rejects_a_value_flag_without_a_module():
    """A dangling ``-X`` must not let arbitrary argv through."""
    argv = ["/app/python3", "-X", "serve", "--user-id", "u1"]
    assert stopping._legacy_runtime_process_matches(_serving_process(argv), _PUBLISHED_LOCK) is False
