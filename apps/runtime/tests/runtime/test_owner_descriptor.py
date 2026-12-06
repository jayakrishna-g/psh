"""Storage ownership remains discoverable independently of versioned records."""

import json
import os
import sys

import pytest
from local_runtime.cli import commands, launching, lock_records, probes, stopping, upgrades
from local_runtime.runtime.ownership import StorageOwner
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version
from typer.testing import CliRunner


def test_fresh_owner_publishes_complete_identity_and_separate_credentials(tmp_path):
    lock = tmp_path / "runtime/instances/version-a/runtime.lock"
    with StorageOwner(data_root=tmp_path / "data", database=tmp_path / "data/cairnly.db",
                      runtime_lock=lock, scope_user_id=None, port=54321,
                      auth_token="private-transport-token") as owner:
        descriptor = StorageOwner.discover(owner.data_root, owner.database)
        assert not lock.exists(), "discovery must not require an instance record"
        assert descriptor["schema_version"] == 1
        assert descriptor["version"] == get_runtime_version()
        assert descriptor["variant"] == VARIANT["variant"]
        assert descriptor["api_version"] == RUNTIME_API_VERSION
        assert descriptor["scope_user_id"] is None
        assert descriptor["executable_path"] == sys.executable
        assert descriptor["pid"] == os.getpid()
        assert descriptor["port"] == 54321
        assert "token" not in descriptor
        for path in owner.descriptor_paths:
            assert "private-transport-token" not in path.read_text()
        connection = json.loads(owner.connection_path.read_text())
        assert connection["owner_id"] == descriptor["owner_id"]
        assert connection["token"] == "private-transport-token"
        if os.name != "nt":
            assert owner.connection_path.stat().st_mode & 0o777 == 0o600
    assert not owner.connection_path.exists()


@pytest.mark.parametrize("scope", [None, "alice"])
def test_ensure_reuses_storage_owner_without_versioned_record(monkeypatch, tmp_path, scope):
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    data = tmp_path / "data" / scope if scope else tmp_path / "data"
    settings = RuntimeSettings(_env_file=None, dev_mode=True, scope_user_id=scope,
                               db_path=data / "cairnly.db", lock_path=tmp_path / "runtime/new/runtime.lock")
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kw: settings)
    monkeypatch.setattr(launching, "_launch_runtime", lambda *a, **kw: pytest.fail("launched duplicate"))
    with StorageOwner(data_root=data, database=settings.db_path,
                      runtime_lock=tmp_path / "runtime/old/runtime.lock", scope_user_id=scope,
                      port=54321, auth_token="private-transport-token") as owner:
        monkeypatch.setattr(probes, "_fetch_health", lambda *a, **kw: {
            "ok": True, "pid": os.getpid(), "storage_owner_id": owner.owner_id,
            "version": get_runtime_version(), "variant": VARIANT["variant"],
            "api_version": RUNTIME_API_VERSION,
        })
        monkeypatch.setattr(probes, "_fetch_runtime_readiness", lambda *a, **kw: (True, None))
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 0, result.stdout
        payload = json.loads(result.stdout)
        assert payload["already_running"] is True
        assert payload["pid"] == os.getpid()
        assert payload["token"] == "private-transport-token"


@pytest.fixture
def owner_settings(monkeypatch, tmp_path):
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    settings = RuntimeSettings(_env_file=None, dev_mode=True,
                               db_path=tmp_path / "data/cairnly.db",
                               lock_path=tmp_path / "runtime/current/runtime.lock")
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kw: settings)
    monkeypatch.setattr(launching, "_launch_runtime", lambda *a, **kw: pytest.fail("launched duplicate"))
    monkeypatch.setattr(stopping, "_stop_existing", lambda *a, **kw: pytest.fail("signalled unverified owner"))
    monkeypatch.setattr(probes, "_fetch_health", lambda *a, **kw: None)
    return settings


@pytest.mark.parametrize("command", ["ensure", "stop"])
@pytest.mark.parametrize("changes", [
    {"schema_version": 2}, {"schema_version": None}, {"variant": "foreign"},
    {"scope_user_id": "someone-else"}, {"api_version": 0},
])
def test_unknown_owner_protocol_or_scope_refuses_even_at_current_instance_path(owner_settings, changes, command):
    settings = owner_settings
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=settings.lock_path) as owner:
        for path in owner.descriptor_paths:
            path.write_text(json.dumps({**json.loads(path.read_text()), **changes}))
        result = CliRunner().invoke(commands.app, [command, "--json", *(["--timeout", "0.1"] if command == "ensure" else [])])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] in {"runtime_storage_owned", "runtime_stop_failed"}
        assert not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)


@pytest.mark.parametrize("damage", ["missing", "malformed", "old-generation", "different-pid"])
def test_missing_or_mismatched_credentials_do_not_disable_auth_or_launch_another_owner(owner_settings, monkeypatch, damage):
    settings = owner_settings
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=settings.lock_path, port=54321, auth_token="private-token") as owner:
        if damage == "missing":
            owner.connection_path.unlink()
        elif damage == "malformed":
            owner.connection_path.write_text("{")
        else:
            value = json.loads(owner.connection_path.read_text())
            value.update({"owner_id": "previous-generation"} if damage == "old-generation" else {"pid": os.getpid() + 1})
            owner.connection_path.write_text(json.dumps(value))
        monkeypatch.setattr(probes, "_fetch_health", lambda *a, **kw: {
            "ok": True, "pid": os.getpid(), "storage_owner_id": owner.owner_id,
            "version": get_runtime_version(), "variant": VARIANT["variant"],
            "api_version": RUNTIME_API_VERSION,
        })
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 3, result.output
        payload = json.loads(result.stdout)
        assert payload["error"] == "transport_auth_required"
        assert "unavailable" in payload["message"]
        assert "private-token" not in result.output


def test_stop_refuses_conflicting_record_at_owners_old_instance_path(owner_settings, monkeypatch, tmp_path):
    import subprocess

    settings = owner_settings
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        previous_path = tmp_path / "runtime/previous/runtime.lock"
        previous_path.parent.mkdir(parents=True)
        with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                          runtime_lock=previous_path):
            lock_records._write_lock(previous_path, child.pid, 0)
            result = CliRunner().invoke(commands.app, ["stop", "--json"])
            assert result.exit_code == 3, result.output
            assert json.loads(result.stdout)["details"]["reason"] == "conflicting_records"
            assert child.poll() is None
    finally:
        child.terminate()
        child.wait(timeout=5)


@pytest.mark.parametrize("contents", [None, "{", "[]"])
def test_ensure_refuses_held_storage_without_readable_owner_metadata(owner_settings, contents):
    settings = owner_settings
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=settings.lock_path) as owner:
        for path in owner.descriptor_paths:
            if contents is None:
                path.unlink()
            else:
                path.write_text(contents)
        # This tests ownership, not startup speed; native process discovery can
        # exceed one second on loaded Windows machines.
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "10"])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] == "runtime_storage_owned"


@pytest.mark.parametrize("failure", ["stop-refused", "storage-retained"])
def test_upgrade_never_starts_over_an_owner_that_did_not_release_storage(owner_settings, monkeypatch, tmp_path, failure):
    from local_runtime import version

    settings = owner_settings
    monkeypatch.setattr(version, "get_runtime_version", lambda: "26.908.0-beta.2")
    monkeypatch.setattr(upgrades, "get_runtime_version", lambda: "26.909.0-beta.5")
    old_path = tmp_path / "runtime/older/runtime.lock"
    old_path.parent.mkdir(parents=True)
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=old_path):
        monkeypatch.setattr(stopping, "_stop_existing", lambda *a, **kw: failure == "storage-retained")
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] == "runtime_stop_failed"
        assert not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)


@pytest.mark.parametrize("previous", ["26.910.0-beta.1", "26.908.0", "unknown"])
def test_upgrade_refuses_newer_cross_channel_or_unknown_versions(owner_settings, monkeypatch, tmp_path, previous):
    from local_runtime import version

    settings = owner_settings
    monkeypatch.setattr(version, "get_runtime_version", lambda: previous)
    monkeypatch.setattr(upgrades, "get_runtime_version", lambda: "26.909.0-beta.5")
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=tmp_path / "runtime/older/runtime.lock"):
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] == "runtime_upgrade_refused"


def test_legacy_owner_without_record_or_verified_endpoint_is_not_stopped(owner_settings, tmp_path):
    settings = owner_settings
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=tmp_path / "runtime/older/runtime.lock") as owner:
        for path in owner.descriptor_paths:
            record = json.loads(path.read_text())
            path.write_text(json.dumps({k: record[k] for k in (
                "owner_id", "pid", "process_started_at", "data_root", "database", "runtime_lock",
            )}))
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["details"]["reason"] == "legacy_owner_unverified"


def test_connection_cleanup_preserves_a_different_generation(tmp_path):
    with StorageOwner(data_root=tmp_path, database=tmp_path / "cairnly.db", auth_token="old") as owner:
        value = {**json.loads(owner.connection_path.read_text()), "owner_id": "replacement", "token": "new"}
        owner.connection_path.write_text(json.dumps(value))
    assert json.loads(owner.connection_path.read_text()) == value


def test_upgrade_does_not_chase_a_new_owner_after_shutdown(owner_settings, monkeypatch, tmp_path):
    from local_runtime import version

    settings = owner_settings
    monkeypatch.setattr(version, "get_runtime_version", lambda: "26.908.0-beta.2")
    monkeypatch.setattr(upgrades, "get_runtime_version", lambda: "26.909.0-beta.5")
    old_path = tmp_path / "runtime/old/runtime.lock"
    old_path.parent.mkdir(parents=True)
    old = StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                       runtime_lock=old_path).acquire()
    replacement = StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                               runtime_lock=tmp_path / "runtime/replacement/runtime.lock")
    calls = []

    def replace(*args, **kwargs):
        calls.append(True)
        old.release()
        replacement.acquire()
        return True

    monkeypatch.setattr(stopping, "_stop_existing", replace)
    try:
        result = CliRunner().invoke(commands.app, ["ensure", "--json", "--timeout", "1"])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["details"]["reason"] == "storage_still_owned"
        assert calls == [True]
        assert StorageOwner.discover(settings.resolved_data_dir, settings.db_path)["owner_id"] == replacement.owner_id
    finally:
        old.release()
        replacement.release()


def test_startup_observer_reports_another_clients_data_operation(owner_settings):
    from filelock import FileLock

    settings = owner_settings
    settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    with FileLock(settings.resolved_data_dir / ".runtime-control.lock", timeout=0):
        result = CliRunner().invoke(commands.app, ["status", "--startup", "--json"])
        assert result.exit_code == 0, result.output
        payload = json.loads(result.stdout)
        assert payload["pending"] and payload["ok"]
        assert payload["startup"]["phase"] == "waiting_for_operation"
