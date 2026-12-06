"""An upgrade must hand over the same client's database before serving it."""

from __future__ import annotations

import json
import os
import time
from types import SimpleNamespace

import psutil
import pytest
from filelock import FileLock
from local_runtime.cli import (
    commands,
    daemon_ops,
    discovery,
    launching,
    lifecycle,
    lock_records,
    probes,
    processes,
    remote_commands,
    runtime_logs,
    stopping,
    upgrades,
)
from local_runtime.runtime.ownership import StorageOwner
from local_runtime.settings import RuntimeSettings, runtime_instance_log_id
from local_runtime.version import RUNTIME_API_VERSION
from typer.testing import CliRunner


@pytest.fixture
def legacy_ssh(monkeypatch, upgrade):
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_ID")
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_UID")
    monkeypatch.setattr(upgrades, "get_runtime_version", lambda: "26.911.2")
    monkeypatch.setenv("CAIRNLY_RUNTIME_VERSION", "26.911.2")
    monkeypatch.setattr(upgrades, "VARIANT", {"variant": "prod"})
    upgrade.path.unlink()
    upgrade.record.clear()
    upgrade.record.update({
        "pid": 1111, "port": 5111, "version": "26.821.6",
        "started_at": "2026-08-25T21:20:37.526569+00:00",
    })
    instances = upgrade.path.parent.parent
    upgrade.settings.lock_path = instances / runtime_instance_log_id("user-1") / "runtime.lock"
    health = {"ok": True, "pid": 1111, "version": "26.821.6", "variant": "prod", "scope_user_id": "user-1"}
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: health)
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(
        pid=pid, create_time=lambda: 123.0,
        cmdline=lambda: ["python3", "-m", "local_runtime", "serve", "--user-id", "user-1"],
        open_files=lambda: [SimpleNamespace(path=str(upgrade.settings.db_path))],
    ))

    def publish():
        upgrade.path = instances / runtime_instance_log_id("user-1", runtime_version=upgrade.record["version"]) / "runtime.lock"
        upgrade.path.parent.mkdir(parents=True, exist_ok=True)
        upgrade.path.write_text(json.dumps(upgrade.record))
        health["version"] = upgrade.record["version"]

    publish()
    return SimpleNamespace(upgrade=upgrade, health=health, publish=publish)


@pytest.mark.parametrize("version", ["26.814.2", "26.814.5", "26.821.6", "26.827.4", "26.703.0-beta.626060526"])
def test_shipped_ssh_locks_without_scope_fields_upgrade_from_verified_health(legacy_ssh, version):
    case = legacy_ssh
    case.upgrade.path.unlink()
    case.upgrade.record["version"] = version
    case.publish()
    assert upgrades._prepare_runtime_upgrade(case.upgrade.settings, deadline=time.monotonic() + 1)
    assert case.upgrade.events == [("stop", 1111)]
    assert not case.upgrade.path.exists()


@pytest.mark.parametrize("change", [
    {"pid": 9999}, {"version": "26.814.2"}, {"variant": "beta"},
    {"scope_user_id": "other-user"}, {"scope_user_id": None}, {"ok": False},
])
def test_legacy_ssh_health_must_verify_the_same_owner_before_stopping(legacy_ssh, change):
    legacy_ssh.health.update(change)
    try:
        upgrades._prepare_runtime_upgrade(legacy_ssh.upgrade.settings, deadline=time.monotonic() + 1)
    except daemon_ops.DaemonCommandError:
        pass
    assert legacy_ssh.upgrade.events == []


@pytest.mark.parametrize("change", [
    {"db_path": "/other/cairnly.db"}, {"scope_user_id": "other-user"},
    {"client_id": "desktop"}, {"client_uid": "other-client"},
    {"storage_owner_protocol": 2},
])
def test_legacy_ssh_health_never_overrides_conflicting_record_fields(legacy_ssh, change):
    legacy_ssh.upgrade.record.update(change)
    legacy_ssh.publish()
    try:
        upgrades._prepare_runtime_upgrade(legacy_ssh.upgrade.settings, deadline=time.monotonic() + 1)
    except daemon_ops.DaemonCommandError:
        pass
    assert legacy_ssh.upgrade.events == []


def test_stage_auth_preserves_ownership_refusal_details(monkeypatch, legacy_ssh):
    monkeypatch.setattr(discovery, "_runtime_status", lambda _: {})
    monkeypatch.setattr(runtime_logs, "_runtime_failure_diagnostics", lambda _: [])
    failure = daemon_ops.DaemonCommandError("runtime_storage_owned", "Owner cannot be verified", owner_pid=1111,
                                     details={"reason": "legacy_identity_unverified"})
    def refuse(*args, **kwargs):
        raise failure
    monkeypatch.setattr(upgrades, "_prepare_runtime_upgrade", refuse)
    result = CliRunner().invoke(commands.app, ["stage-auth", "--user-id", "user-1", "--json"], input="synthetic-session")
    assert result.exit_code == 3
    assert json.loads(result.stderr) == failure.payload
    assert "synthetic-session" not in result.output


@pytest.mark.parametrize("evidence", ["empty", "different-database", "access-denied", "pid-reused"])
def test_legacy_ssh_requires_open_database_and_process_evidence(monkeypatch, legacy_ssh, evidence):
    process = psutil.Process(1111)
    def files():
        if evidence == "access-denied":
            raise psutil.AccessDenied(1111)
        return [] if evidence == "empty" else [SimpleNamespace(path="/other/cairnly.db")]
    process.open_files = files
    monkeypatch.setattr(psutil, "Process", lambda _: process)
    if evidence == "pid-reused":
        monkeypatch.setattr(stopping, "recorded_process_matches", lambda *_: False)
    try:
        upgrades._prepare_runtime_upgrade(legacy_ssh.upgrade.settings, deadline=time.monotonic() + 1)
    except daemon_ops.DaemonCommandError:
        pass
    assert legacy_ssh.upgrade.events == []


@pytest.mark.parametrize("version,variant,protocol", [
    ("26.703.0-beta.626060526", "beta", None),
    ("26.703.0-beta.626060527", "prod", None),
    ("26.703.0-beta.626060526", "prod", 1),
    ("26.912.0", "prod", None),
    ("unknown", "prod", None),
])
def test_legacy_prod_exception_never_authorizes_other_builds_or_channels(legacy_ssh, version, variant, protocol):
    case = legacy_ssh
    case.upgrade.path.unlink()
    case.upgrade.record.update(version=version, storage_owner_protocol=protocol)
    case.publish()
    case.health["variant"] = variant
    with pytest.raises(daemon_ops.DaemonCommandError):
        upgrades._prepare_runtime_upgrade(case.upgrade.settings, deadline=time.monotonic() + 1)
    assert case.upgrade.events == []


def test_legacy_ssh_rechecks_health_after_acquiring_predecessor_lock(monkeypatch, legacy_ssh):
    from contextlib import contextmanager
    original = FileLock
    @contextmanager
    def lock(path, **kwargs):
        with original(path, **kwargs):
            if path == legacy_ssh.upgrade.path.with_suffix(".control.lock"):
                legacy_ssh.health["version"] = "changed"
            yield
    monkeypatch.setattr(upgrades, "FileLock", lock)
    with pytest.raises(daemon_ops.DaemonCommandError, match="identity changed"):
        upgrades._prepare_runtime_upgrade(legacy_ssh.upgrade.settings, deadline=time.monotonic() + 1)
    assert legacy_ssh.upgrade.events == []


@pytest.fixture
def upgrade(monkeypatch, tmp_path):
    # This fixture models recorded PIDs. Host process discovery is covered by
    # the legacy-discovery tests and real-process upgrade suites.
    # Recorded predecessor PIDs must not match the test worker itself.
    monkeypatch.setattr(os, "getpid", lambda: 3333)
    monkeypatch.setattr(psutil, "process_iter", lambda: iter(()))
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_CLIENT_ID", "desktop")
    monkeypatch.setenv("CAIRNLY_RUNTIME_CLIENT_UID", "same-desktop-profile")
    for cli_module in (discovery, upgrades):
        monkeypatch.setattr(cli_module, "get_runtime_version", lambda: "26.909.0-beta.5")
    for cli_module in (discovery, upgrades):
        monkeypatch.setattr(cli_module, "VARIANT", {"variant": "beta"})
    settings = RuntimeSettings(
        _env_file=None, dev_mode=True, scope_user_id="user-1",
        db_path=tmp_path / "data/user-1/cairnly.db",
        lock_path=tmp_path / "runtime/instances/new/runtime.lock",
    )
    old_path = tmp_path / "runtime/instances/old/runtime.lock"
    old_path.parent.mkdir(parents=True)
    settings.lock_path.parent.mkdir(parents=True)
    old = {
        "pid": 1111, "port": 5111, "version": "26.908.0-beta.2",
        "started_at": "2026-09-08T18:27:37+00:00",
        "db_path": str(settings.db_path), "scope_user_id": "user-1",
        "client_id": "desktop", "client_uid": "same-desktop-profile", "token": "test-transport-token",
    }
    old_path.write_text(json.dumps(old))
    alive = {1111}
    events = []
    for cli_module in (commands, remote_commands):
        monkeypatch.setattr(cli_module, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(StorageOwner, "discover", lambda *_args: None)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: pid in alive)
    # Synthetic live PIDs need matching process evidence when status checks
    # the legacy publication time; do not consult unrelated host PIDs.
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(
        pid=pid, create_time=lambda: 123.0,
        cmdline=lambda: ["/bin/python3", "-m", "local_runtime", "serve"],
    ))

    def health(port):
        return {
            "ok": True, "pid": 1111 if port == 5111 else 2222,
            "version": old["version"] if port == 5111 else upgrades.get_runtime_version(),
            "variant": "beta", "api_version": RUNTIME_API_VERSION,
        }

    monkeypatch.setattr(probes, "_fetch_health", health)

    def stop(path, *, record=None):
        if record is not None:
            assert record == lock_records._read_lock(path), "stop must retain the discovered identity"
        else:
            record = lock_records._read_lock(path)
        if record:
            events.append(("stop", record["pid"]))
            alive.discard(record["pid"])
            path.unlink()
        return True

    def launch(_settings, **_kwargs):
        assert 1111 not in alive, "the legacy writer must exit before a new worker starts"
        events.append(("launch", 2222))
        alive.add(2222)
        settings.lock_path.write_text(json.dumps({
            **old, "pid": 2222, "port": 5222, "version": upgrades.get_runtime_version(),
            "storage_owner_protocol": 1,
        }))
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(stopping, "_stop_existing", stop)
    monkeypatch.setattr(launching, "_launch_runtime", launch)
    monkeypatch.setattr(probes, "_fetch_runtime_readiness", lambda _port: (True, None))
    return SimpleNamespace(
        settings=settings, path=old_path, record=old, alive=alive, events=events,
    )


def test_ensure_retries_own_storage_blocked_worker_after_legacy_exits(monkeypatch, upgrade):
    upgrade.alive.discard(1111)
    upgrade.alive.add(2222)
    upgrade.settings.lock_path.write_text(json.dumps({
        **upgrade.record, "pid": 2222, "port": 5222,
        "version": upgrades.get_runtime_version(), "storage_owner_protocol": 1,
    }))

    def readiness(_port):
        if ("launch", 2222) in upgrade.events:
            return True, None
        return False, {
            "ok": False, "error": "runtime_storage_initialization_failed",
            "message": "Old daemon held storage during initialization",
            "details": {"cause_code": "runtime_storage_owned", "owner_pid": 1111},
        }

    monkeypatch.setattr(probes, "_fetch_runtime_readiness", readiness)
    result = lifecycle._ensure_runtime(upgrade.settings, timeout_seconds=2)
    assert result["ready"] is True
    assert upgrade.events == [("stop", 2222), ("launch", 2222)]


def test_upgrade_removes_dead_legacy_record_before_its_pid_can_be_reused(upgrade):
    upgrade.alive.clear()
    assert lifecycle._ensure_runtime(upgrade.settings, timeout_seconds=1)["ready"]
    assert not upgrade.path.exists()
    upgrade.alive.add(1111)
    assert lifecycle._ensure_runtime(upgrade.settings, timeout_seconds=1)["already_running"]
    assert upgrade.events == [("launch", 2222)]


def test_dead_legacy_cleanup_rechecks_record_under_control_lock(monkeypatch, upgrade):
    from contextlib import contextmanager

    upgrade.alive.clear()
    original = FileLock
    replacement = {**upgrade.record, "pid": 3333}

    @contextmanager
    def lock(path, **kwargs):
        with original(path, **kwargs):
            if path == upgrade.path.with_suffix(".control.lock"):
                upgrade.path.write_text(json.dumps(replacement))
                upgrade.alive.add(3333)
            yield

    for cli_module in (daemon_ops, upgrades):
        monkeypatch.setattr(cli_module, "FileLock", lock)
    with pytest.raises(daemon_ops.DaemonCommandError, match="changed"):
        lifecycle._ensure_runtime(upgrade.settings, timeout_seconds=1)
    assert json.loads(upgrade.path.read_text()) == replacement
    assert upgrade.events == []


@pytest.mark.parametrize("lease_aware", [False, True])
@pytest.mark.parametrize("failed_worker", [False, True])
def test_ensure_hands_over_old_version_before_opening_storage(monkeypatch, upgrade, lease_aware, failed_worker):
    if lease_aware:
        upgrade.record["storage_owner_protocol"] = 1
        upgrade.path.write_text(json.dumps(upgrade.record))
    if failed_worker:
        upgrade.settings.lock_path.write_text(json.dumps({
            **upgrade.record, "pid": 2222, "port": 5222,
            "version": upgrades.get_runtime_version(), "storage_owner_protocol": 1,
        }))
        upgrade.alive.add(2222)

        def readiness(_port):
            if ("launch", 2222) in upgrade.events:
                return True, None
            return False, {
                "ok": False, "error": "runtime_storage_initialization_failed",
                "message": "Legacy writer still owns the database", "retryable": False,
            }

        monkeypatch.setattr(probes, "_fetch_runtime_readiness", readiness)

    result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
    assert result.exit_code == 0, result.output or result.exception
    assert json.loads(result.stdout)["ready"] is True
    assert upgrade.events == [
        ("stop", 1111), *([("stop", 2222)] if failed_worker else []), ("launch", 2222),
    ]


@pytest.mark.parametrize("health_available", [False, True])
def test_tagged_release_lock_shape_never_allows_a_second_writer(monkeypatch, upgrade, health_available):
    # Exact required/selected optional fields from v26.710.0-beta.3 _write_lock;
    # that release did not record db_path, scope_user_id or process_started_at.
    old = {
        "pid": 1111, "port": 5111, "started_at": "2026-09-08T18:27:37+00:00",
        "version": "26.710.0-beta.3", "client_id": "desktop",
        "client_uid": "same-desktop-profile", "token": "legacy-test-token",
    }
    upgrade.record.clear()
    upgrade.record.update(old)
    upgrade.path.write_text(json.dumps(old))
    original_health = probes._fetch_health
    monkeypatch.setattr(probes, "_fetch_health", lambda port: (
        {**original_health(port), "scope_user_id": "user-1"}
        if health_available or port != 5111 else None
    ))
    # An inaccessible process leaves ownership ambiguous; it must block startup.
    monkeypatch.setattr(psutil, "Process", lambda pid: (_ for _ in ()).throw(psutil.AccessDenied(pid)))
    result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "0.1"])
    if health_available:
        assert result.exit_code == 0, result.output or result.exception
        assert upgrade.events == [("stop", 1111), ("launch", 2222)]
    else:
        assert result.exit_code != 0
        payload = json.loads(result.stdout)
        assert payload["error"] == "runtime_storage_owned"
        assert payload["details"]["reason"] == "legacy_identity_unverified"
        assert "another Runtime client" not in payload["message"]
        assert payload["owner_pid"] == 1111 and payload["owner_lock"] == str(upgrade.path)
        assert upgrade.events == []


@pytest.mark.parametrize("entrypoint", ["ensure", "worker", "repair"])
def test_shipped_lock_with_newer_unrelated_pid_does_not_block_storage(monkeypatch, upgrade, entrypoint):
    from datetime import UTC, datetime

    from local_runtime.runtime.ownership import assert_no_legacy_writer

    record = {
        "pid": 1111, "port": 5111, "version": "26.710.0-beta.3",
        "started_at": datetime.fromtimestamp(123, UTC).isoformat(),
        "client_id": "desktop", "client_uid": "same-desktop-profile",
    }
    upgrade.path.write_text(json.dumps(record))
    process = SimpleNamespace(pid=1111, create_time=lambda: 456.0, cmdline=lambda: ["/usr/bin/sleep", "60"])
    monkeypatch.setattr(psutil, "Process", lambda _pid: process)
    monkeypatch.setattr(probes, "_fetch_health", lambda port: None if port == 5111 else {
        "ok": True, "pid": 2222, "version": upgrades.get_runtime_version(),
        "variant": "beta", "api_version": RUNTIME_API_VERSION,
    })

    def launch(_settings, **_kwargs):
        upgrade.events.append(("launch", 2222))
        upgrade.alive.add(2222)
        upgrade.settings.lock_path.write_text(json.dumps({
            "pid": 2222, "port": 5222, "version": upgrades.get_runtime_version(),
            "storage_owner_protocol": 1, "token": "test-transport-token",
        }))
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(launching, "_launch_runtime", launch)
    if entrypoint == "ensure":
        result = lifecycle._ensure_runtime(upgrade.settings, timeout_seconds=1)
        assert result["ready"] is True
        assert upgrade.events == [("launch", 2222)]
    elif entrypoint == "worker":
        assert_no_legacy_writer(upgrade.settings)
        assert upgrade.events == []
    else:
        assert stopping._stop_database_runtime_instances(upgrade.settings) == []
        assert upgrade.events == []
    assert 1111 in upgrade.alive and not upgrade.path.exists()


def test_worker_refuses_tagged_release_without_health_or_database_metadata(monkeypatch, upgrade):
    from local_runtime.runtime.ownership import StorageOwnedError, assert_no_legacy_writer

    upgrade.path.write_text(json.dumps({
        "pid": 1111, "port": 5111, "started_at": "2026-09-08T18:27:37+00:00",
        "version": "26.710.0-beta.3", "client_id": "desktop",
        "client_uid": "same-desktop-profile",
    }))
    monkeypatch.setattr(probes, "_fetch_health", lambda port: None)
    monkeypatch.setattr(psutil, "Process", lambda pid: (_ for _ in ()).throw(psutil.AccessDenied(pid)))
    with pytest.raises(StorageOwnedError):
        assert_no_legacy_writer(upgrade.settings)


@pytest.mark.parametrize("health", [None, {"pid": 1111, "ok": True}, {"pid": 9999, "ok": True, "scope_user_id": "user-1"}])
def test_database_repair_refuses_unknown_legacy_scope(monkeypatch, upgrade, health):
    upgrade.path.write_text(json.dumps({"pid": 1111, "port": 5111, "version": "26.710.0-beta.3"}))
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: health)
    assert stopping._stop_database_runtime_instances(upgrade.settings) == [upgrade.path]
    assert upgrade.events == []


@pytest.mark.parametrize("change", [
    {"client_uid": "another-profile"}, {"client_uid": None},
    {"client_id": "cli"}, {"scope_user_id": "another-user"},
    {"version": "26.910.0-beta.1"}, {"version": "unknown"},
    {"version": "26.908.0"}, {"version": "26.909.0-beta.5"},
])
def test_ensure_refuses_ambiguous_peer_or_non_upgrade_before_any_stop(upgrade, change):
    upgrade.record.update(change)
    upgrade.path.write_text(json.dumps(upgrade.record))
    result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
    assert result.exit_code != 0
    assert json.loads(result.stdout)["error"] in {"runtime_storage_owned", "runtime_upgrade_refused"}
    assert upgrade.events == [] and upgrade.alive == {1111}


@pytest.mark.parametrize("change", [
    {}, {"client_uid": "another-client"}, {"client_id": "desktop"},
    {"scope_user_id": "another-user"}, {"storage_owner_protocol": None},
    {"storage_owner_protocol": 2},
    {"version": "26.910.0-beta.1"}, {"version": "26.908.0"},
    {"version": "unknown"}, {"version": "26.909.0-beta.5"},
])
def test_ssh_default_instance_handover_requires_matching_scope_identity_and_older_release(monkeypatch, upgrade, change):
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_ID")
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_UID")
    monkeypatch.setenv("CAIRNLY_RUNTIME_VERSION", upgrades.get_runtime_version())
    upgrade.record.pop("client_id")
    upgrade.record.pop("client_uid")
    upgrade.record["storage_owner_protocol"] = 1
    upgrade.record.update(change)
    instances = upgrade.path.parent.parent
    # The same-version negative stays in a different instance: a peer cannot
    # make its directory authoritative just by claiming our release version.
    previous_version = upgrade.record["version"] if change != {"version": upgrades.get_runtime_version()} else "peer"
    old = instances / runtime_instance_log_id("user-1", runtime_version=previous_version) / "runtime.lock"
    old.parent.mkdir(exist_ok=True)
    upgrade.path.unlink()
    old.write_text(json.dumps(upgrade.record))
    upgrade.settings.lock_path = instances / runtime_instance_log_id("user-1") / "runtime.lock"

    if change not in ({}, {"storage_owner_protocol": None}):
        with pytest.raises(daemon_ops.DaemonCommandError):
            upgrades._prepare_runtime_upgrade(upgrade.settings, deadline=time.monotonic() + 1)
        assert upgrade.events == [] and old.exists() and upgrade.alive == {1111}
    else:
        assert upgrades._prepare_runtime_upgrade(upgrade.settings, deadline=time.monotonic() + 1)
        assert upgrade.events == [("stop", 1111)] and not old.exists()


@pytest.mark.parametrize("override", [None, "CAIRNLY_RUNTIME_INSTANCE_DIR", "CAIRNLY_RUNTIME_LOG_ID", "CAIRNLY_RUNTIME_INSTANCE"])
def test_default_client_ids_never_authorize_unknown_or_overridden_instance_paths(monkeypatch, upgrade, override):
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_ID")
    monkeypatch.delenv("CAIRNLY_RUNTIME_CLIENT_UID")
    monkeypatch.setenv("CAIRNLY_RUNTIME_VERSION", upgrades.get_runtime_version())
    upgrade.record.pop("client_id")
    upgrade.record.pop("client_uid")
    upgrade.record["storage_owner_protocol"] = 1
    if override:
        instances = upgrade.path.parent.parent
        upgrade.path.unlink()
        upgrade.path = instances / runtime_instance_log_id(
            "user-1", runtime_version=upgrade.record["version"],
        ) / "runtime.lock"
        upgrade.path.parent.mkdir(exist_ok=True)
        upgrade.settings.lock_path = instances / runtime_instance_log_id("user-1") / "runtime.lock"
        monkeypatch.setenv(override, "custom-instance")
    upgrade.path.write_text(json.dumps(upgrade.record))
    with pytest.raises(daemon_ops.DaemonCommandError):
        upgrades._prepare_runtime_upgrade(upgrade.settings, deadline=time.monotonic() + 1)
    assert upgrade.events == [] and upgrade.alive == {1111}


def test_remote_up_preserves_owner_when_upgrade_shutdown_is_denied(monkeypatch, upgrade):
    monkeypatch.setattr(stopping, "_stop_existing", lambda _path, **_kwargs: False)
    result = CliRunner().invoke(commands.app, ["remote-up", "--json", "--timeout", "1"])
    assert result.exit_code != 0
    assert json.loads(result.stderr)["error"] == "runtime_stop_failed"
    assert upgrade.path.exists() and upgrade.alive == {1111} and upgrade.events == []


@pytest.mark.parametrize("command", ["ensure", "remote-up"])
def test_start_does_not_launch_after_handover_uses_startup_deadline(monkeypatch, upgrade, command):
    clock = [0.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    def prepare(*_args, **_kwargs):
        clock[0] = 2.0
        return True

    monkeypatch.setattr(upgrades, "_prepare_runtime_upgrade", prepare)
    monkeypatch.setattr(launching, "_launch_runtime", lambda *_args, **_kwargs: pytest.fail("deadline must prevent launch"))
    result = CliRunner().invoke(commands.app, [command, "--json", "--timeout", "1"])
    assert result.exit_code != 0
    assert json.loads(result.stderr if command == "remote-up" else result.stdout)["error"] == "runtime_start_timeout"


def test_upgrade_does_not_touch_another_database(monkeypatch, upgrade, tmp_path):
    upgrade.record["db_path"] = str(tmp_path / "other/cairnly.db")
    upgrade.path.write_text(json.dumps(upgrade.record))

    def launch(*_args, **_kwargs):
        upgrade.events.append(("launch", None))
        raise RuntimeError("launch reached")

    monkeypatch.setattr(launching, "_launch_runtime", launch)
    result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
    assert result.exit_code == 3
    assert json.loads(result.stdout)["error"] == "runtime_control_failed"
    assert upgrade.events == [("launch", None)] and upgrade.alive == {1111}


def test_upgrade_refuses_external_storage_owner_before_stopping_predecessor(monkeypatch, upgrade, tmp_path):
    monkeypatch.setattr(StorageOwner, "discover", lambda *_args: {
        "data_root": str(upgrade.settings.resolved_data_dir.resolve()),
        "database": str(upgrade.settings.db_path.resolve()),
        "runtime_lock": str(tmp_path / "another-client/runtime.lock"),
    })
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0 and json.loads(result.stdout)["error"] == "runtime_storage_owned"
    assert upgrade.events == []


def test_upgrade_validates_all_owners_before_stopping_any(upgrade):
    peer = upgrade.path.parent.with_name("z-peer") / "runtime.lock"
    peer.parent.mkdir()
    peer.write_text(json.dumps({**upgrade.record, "client_uid": "peer", "pid": 3333}))
    upgrade.alive.add(3333)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0 and json.loads(result.stdout)["error"] == "runtime_storage_owned"
    assert upgrade.events == [] and upgrade.alive == {1111, 3333}


def test_failed_predecessor_stop_never_launches_another_writer(monkeypatch, upgrade):
    monkeypatch.setattr(stopping, "_stop_existing", lambda _path, **_kwargs: False)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0 and json.loads(result.stdout)["error"] == "runtime_stop_failed"
    assert upgrade.events == []


def test_upgrade_rechecks_record_after_waiting_for_old_control_lock(monkeypatch, upgrade):
    real_lock = FileLock

    class ReplacedLock:
        def __init__(self, path, **kwargs):
            self.path = path
            self.lock = real_lock(path, **kwargs)

        def __enter__(self):
            self.lock.acquire()
            if self.path == upgrade.path.with_suffix(".control.lock"):
                upgrade.path.write_text(json.dumps({**upgrade.record, "client_uid": "replacement"}))
            return self

        def __exit__(self, *_args):
            self.lock.release()

    for cli_module in (daemon_ops, upgrades):
        monkeypatch.setattr(cli_module, "FileLock", ReplacedLock)
    result = CliRunner().invoke(commands.app, ["ensure", "--json"])
    assert result.exit_code != 0 and json.loads(result.stdout)["error"] == "runtime_upgrade_refused"
    assert upgrade.events == []
