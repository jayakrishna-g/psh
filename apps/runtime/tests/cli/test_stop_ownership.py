"""Stop must account for every discovery source without targeting replacements."""

import json
import os
import subprocess
import sys
import time
from contextlib import contextmanager
from types import SimpleNamespace

import httpx2
import psutil
import pytest
from local_runtime.cli import commands, discovery, lock_records, probes, processes, stopping
from local_runtime.runtime.ownership import StorageOwner
from local_runtime.settings import RuntimeSettings
from typer.testing import CliRunner


@pytest.mark.parametrize("worker_stops", [True, False])
def test_stop_accounts_for_verified_worker_after_reload_supervisor_exits(settings, monkeypatch, worker_stops):
    supervisor = {"pid": 10001, "process_started_at": 1.0, "reload": True}
    owner = {"pid": 10002, "process_started_at": 2.0,
             "runtime_lock": str(settings.lock_path.resolve()),
             "data_root": str(settings.resolved_data_dir.resolve()),
             "database": str(settings.db_path.resolve())}
    monkeypatch.setattr(discovery, "_runtime_status", lambda *_: {"running": False})
    monkeypatch.setattr(discovery, "_runtime_discovery", lambda *_: (owner, supervisor, settings.lock_path, "storage_owner"))
    monkeypatch.setattr(discovery, "_live_record", lambda path: supervisor if path == settings.lock_path else None)
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(pid=pid))
    monkeypatch.setattr(discovery, "recorded_process_matches", lambda *_: True)
    monkeypatch.setattr(processes, "_is_descendant_process", lambda child, parent: (child, parent) == (10002, 10001))
    monkeypatch.setattr(StorageOwner, "storage_available", lambda *_: True)
    stopped = []

    def stop(_path, *, record):
        stopped.append(record)
        return record["pid"] == 10001 or worker_stops

    monkeypatch.setattr(stopping, "_stop_existing", stop)
    result = CliRunner().invoke(commands.app, ["stop", "--json"])
    assert result.exit_code == (0 if worker_stops else 3), result.output
    assert [record["pid"] for record in stopped] == [10001, 10002]
    assert stopped[1]["process_started_at"] == 2.0


@pytest.fixture
def settings(monkeypatch, tmp_path):
    for key in list(os.environ):
        if key.startswith(("CAIRNLY_", "RUNTIME_", "PYAPP_")) or key == "SCOPE_USER_ID":
            monkeypatch.delenv(key)
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(tmp_path / "logs"))
    value = RuntimeSettings(
        _env_file=None, dev_mode=True, scope_user_id="stop-user", default_cwd=tmp_path,
        db_path=tmp_path / "data/stop-user/cairnly.db", lock_path=tmp_path / "runtime/runtime.lock",
        api_gateway_url="http://127.0.0.1:1", supabase_url="http://127.0.0.1:1",
    )
    value.lock_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(probes, "_fetch_health", lambda *a, **kw: None)
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kw: value)
    return value


@contextmanager
def child(settings, *, owner=False):
    gate = settings.lock_path.parent / "ready"
    gate.unlink(missing_ok=True)
    program = "import time; time.sleep(90)"
    if owner:
        program = """
import sys, time
from pathlib import Path
from local_runtime.runtime.ownership import StorageOwner
root, db, lock, gate = map(Path, sys.argv[1:])
with StorageOwner(data_root=root, database=db, runtime_lock=lock, scope_user_id="stop-user"):
    gate.write_text('ready')
    time.sleep(90)
"""
    process = subprocess.Popen(
        [sys.executable, "-c", program, str(settings.resolved_data_dir), str(settings.db_path),
         str(settings.lock_path), str(gate)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    try:
        if owner:
            deadline = time.monotonic() + 10
            while not gate.exists():
                assert process.poll() is None, process.stderr.read().decode()
                assert time.monotonic() < deadline, "isolated storage owner did not start"
                time.sleep(0.02)
        yield process
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
        process.wait(timeout=5)
        process.stderr.close()


@pytest.mark.parametrize("record", [None, "{", "[]", "{}", '{"pid":"invalid"}',
                                  '{"pid":1073741824,"port":12345}'])
def test_stop_json_stops_descriptor_owner_without_valid_instance_record(settings, record):
    with child(settings, owner=True) as process:
        if record is not None:
            settings.lock_path.write_text(record)
        assert discovery._runtime_status(settings)["running"] is True
        result = CliRunner().invoke(commands.app, ["stop", "--json"])
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout) == {"ok": True}
        process.wait(timeout=5)
        assert discovery._runtime_status(settings)["running"] is False


def test_unrelated_health_port_does_not_hide_or_receive_stop_of_verified_pid(settings, monkeypatch):
    with child(settings) as process:
        lock_records._write_lock(settings.lock_path, process.pid, 12345)
        monkeypatch.setattr(probes, "_fetch_health", lambda *a, **kw: {"ok": True, "pid": os.getpid()})
        monkeypatch.setattr(httpx2, "post", lambda *a, **kw: pytest.fail("unrelated port signalled"))
        assert discovery._runtime_status(settings)["running"] is True
        assert stopping._stop_configured_runtime(settings) is True
        process.wait(timeout=5)


def test_confirmed_force_stop_kills_only_the_expected_scoped_owner(settings, monkeypatch):
    with child(settings, owner=True) as process, child(settings) as unrelated:
        started_at = psutil.Process(process.pid).create_time()
        settings.db_path.write_text("saved database fixture")
        monkeypatch.setattr(probes, "_fetch_health", lambda *_args, **_kwargs: {"pid": process.pid})
        monkeypatch.setattr(stopping, "make_local_sync_http_client", lambda **_kwargs: pytest.fail("force stop attempted HTTP shutdown"))
        monkeypatch.setattr(psutil.Process, "terminate", lambda *_: pytest.fail("force stop waited for terminate"))
        result = CliRunner().invoke(commands.app, [
            "stop", "--json", "--force", "--user-id", "stop-user",
            "--expected-pid", str(process.pid), "--expected-started-at", str(started_at),
        ])
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout) == {"ok": True}
        process.wait(timeout=5)
        assert unrelated.poll() is None
        assert settings.db_path.read_text() == "saved database fixture"
        # The context manager must still be able to clean up its unrelated child.
        monkeypatch.undo()


@pytest.mark.parametrize("change", ["pid", "birth"])
def test_force_stop_refuses_a_replacement_before_signalling(settings, monkeypatch, change):
    with child(settings, owner=True) as process:
        started_at = psutil.Process(process.pid).create_time()
        monkeypatch.setattr(psutil.Process, "kill", lambda *_: pytest.fail("replacement signalled"))
        result = CliRunner().invoke(commands.app, [
            "stop", "--json", "--force", "--user-id", "stop-user",
            "--expected-pid", str(process.pid + 1 if change == "pid" else process.pid),
            "--expected-started-at", str(started_at - 1 if change == "birth" else started_at),
        ])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] == "runtime_stop_target_changed"
        assert process.poll() is None
        assert StorageOwner.discover(settings.resolved_data_dir, settings.db_path)["pid"] == process.pid


def test_force_stop_without_discoverable_record_refuses_a_live_expected_process(settings, monkeypatch):
    with child(settings) as process:
        started_at = psutil.Process(process.pid).create_time()
        monkeypatch.setattr(discovery, "_runtime_discovery", lambda *_: (None, None, settings.lock_path, "absent"))
        result = CliRunner().invoke(commands.app, [
            "stop", "--json", "--force", "--user-id", "stop-user",
            "--expected-pid", str(process.pid), "--expected-started-at", str(started_at),
        ])
        assert result.exit_code == 3, "An undiscovered live target must not be reported stopped: " + result.output
        assert json.loads(result.stdout)["error"] == "runtime_stop_target_changed"
        assert process.poll() is None, "No ownership record means no permission to signal"


def test_force_stop_can_succeed_when_expected_process_already_exited(settings):
    with child(settings) as process:
        started_at = psutil.Process(process.pid).create_time()
        process.terminate()
        process.wait(timeout=5)
        result = CliRunner().invoke(commands.app, [
            "stop", "--json", "--force", "--user-id", "stop-user",
            "--expected-pid", str(process.pid), "--expected-started-at", str(started_at),
        ])
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout) == {"ok": True}


def test_normal_local_stop_keeps_migration_retryable_and_rebuild_structured(settings, monkeypatch, tmp_path):
    from local_runtime.persistence.sql import rebuild
    from local_runtime.persistence.sql.engine import _is_transient_migration_error
    from local_runtime.runtime import process_identity

    record = {"pid": 424242, "port": 0, "process_started_at": 123.0, "process_start_marker": "original", "version": "older-runtime"}
    old_lock = settings.lock_path.parent / "older/runtime.lock"
    old_lock.parent.mkdir()
    old_lock.write_text(json.dumps(record))
    signals = []
    process = SimpleNamespace(pid=424242, create_time=lambda: 123.0,
                              terminate=lambda: signals.append("terminate"), kill=lambda: signals.append("kill"))
    monkeypatch.setattr(processes, "_is_process_alive", lambda _: True)
    monkeypatch.setattr(process_identity, "process_start_marker", lambda _: "original")
    monkeypatch.setattr(psutil, "Process", lambda _: process)
    monkeypatch.setattr(processes, "_wait_for_exit", lambda *_: False)
    monkeypatch.setattr(stopping, "_database_runtime_lock_paths", lambda _: [old_lock])
    monkeypatch.setattr(stopping, "_runtime_lock_targets_database", lambda *_: True)
    with pytest.raises(PermissionError, match="before database migration") as failure:
        stopping._prepare_database_migration(settings)
    assert _is_transient_migration_error(failure.value), "A slow-exiting local daemon should consume the migration retry budget"
    assert lock_records._read_lock(old_lock) == record
    request = tmp_path / "rebuild-request.json"
    request.write_text(json.dumps({"owner_user_id": "stop-user", "workspaces": []}))
    monkeypatch.setattr(rebuild, "rebuild_database_from_chat_files", lambda **_: pytest.fail("Live owner must block rebuild"))
    result = CliRunner().invoke(commands.app, [
        "rebuild-database", "--request", str(request), "--confirm-data-loss", "--json",
    ])
    assert result.exit_code == 1, result.output
    assert json.loads(result.stderr)["error"] == "runtime_still_running"
    assert "Traceback" not in result.output
    assert signals == ["terminate", "kill", "terminate", "kill"]


@pytest.mark.parametrize("arguments", [
    ["--expected-pid", "1", "--expected-started-at", "1"],
    ["--user-id", "stop-user"],
])
def test_force_stop_requires_user_scope_and_confirmed_process_identity(settings, arguments):
    with child(settings, owner=True) as process:
        result = CliRunner().invoke(commands.app, ["stop", "--json", "--force", *arguments])
        assert result.exit_code == 3, result.output
        assert json.loads(result.stdout)["error"] == "runtime_force_stop_confirmation_required"
        assert process.poll() is None


@pytest.mark.parametrize("source", ["owner", "launch"])
def test_divergent_live_records_refuse_before_signalling(settings, source):
    with child(settings) as first, child(settings, owner=source == "owner") as second:
        lock_records._write_lock(settings.lock_path, first.pid, 0)
        if source == "launch":
            lock_records._write_lock(settings.lock_path.with_suffix(".launch.json"), second.pid, 0)
        result = CliRunner().invoke(commands.app, ["stop", "--json"])
        assert result.exit_code == 3, result.output
        details = json.loads(result.stdout)["details"]
        assert details["reason"] == "conflicting_records"
        assert first.poll() is None and second.poll() is None


def test_stop_preserves_and_reports_replacement_published_after_exit(settings, monkeypatch):
    with child(settings) as first, child(settings) as replacement:
        lock_records._write_lock(settings.lock_path, first.pid, 0)
        original_wait = processes._wait_for_exit

        def replace_after_exit(pid, timeout):
            stopped = original_wait(pid, timeout)
            if stopped:
                lock_records._write_lock(settings.lock_path, replacement.pid, 0)
            return stopped

        monkeypatch.setattr(processes, "_wait_for_exit", replace_after_exit)
        result = CliRunner().invoke(commands.app, ["stop", "--json"])
        assert result.exit_code == 3, result.output
        payload = json.loads(result.stdout)
        assert payload["details"]["reason"] == "runtime_replaced"
        assert payload["details"]["after"]["pid"] == replacement.pid
        assert lock_records._read_lock(settings.lock_path)["pid"] == replacement.pid
        assert replacement.poll() is None


def test_released_lease_descriptor_is_not_a_running_daemon(settings):
    owner = StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                         runtime_lock=settings.lock_path).acquire()
    records = [(path, path.read_text()) for path in owner.descriptor_paths]
    owner.release()
    for path, record in records:
        path.write_text(record)
    assert psutil.pid_exists(os.getpid())
    assert StorageOwner.discover(settings.resolved_data_dir, settings.db_path) is None
    assert discovery._runtime_status(settings)["running"] is False


def test_cleanup_cannot_remove_new_generation(settings):
    lock_records._write_lock(settings.lock_path, os.getpid(), 12345)
    old = lock_records._read_lock(settings.lock_path)
    lock_records._write_lock(settings.lock_path, os.getpid(), 12346)
    lock_records._remove_lock(settings.lock_path, expected=old)
    assert lock_records._read_lock(settings.lock_path)["port"] == 12346


def test_missing_owner_metadata_cannot_report_success_while_storage_is_locked(settings, monkeypatch):
    monkeypatch.setattr(psutil.Process, "terminate", lambda *_: pytest.fail("unverified signal"))
    with StorageOwner(data_root=settings.resolved_data_dir, database=settings.db_path,
                      runtime_lock=settings.lock_path) as owner:
        for path in owner.descriptor_paths:
            path.unlink()
        result = CliRunner().invoke(commands.app, ["stop", "--json"])
        assert result.exit_code == 3
        assert json.loads(result.stdout)["details"]["reason"] == "storage_still_owned"


@pytest.mark.parametrize("release_after_exit", [True, False])
def test_stop_waits_for_delayed_os_lease_release_after_verified_exit(
    settings, monkeypatch, release_after_exit
):
    """Process exit observation can precede the kernel dropping its last lease."""
    import threading

    from filelock import FileLock

    locks = []
    timer = None
    original_wait = processes._wait_for_exit

    def release():
        for lock in reversed(locks):
            lock.release()

    def delay_lease_release(pid, timeout):
        nonlocal timer
        stopped = original_wait(pid, timeout)
        if stopped and timer is None:
            root = settings.resolved_data_dir
            root.mkdir(parents=True, exist_ok=True)
            for path in (root / ".runtime-owner.lock", root / ".cairnly.db.runtime-owner.lock"):
                lock = FileLock(path, timeout=0, thread_local=False)
                lock.acquire()
                locks.append(lock)
            if release_after_exit:
                timer = threading.Timer(0.4, release)
                timer.start()
        return stopped

    monkeypatch.setattr(processes, "_wait_for_exit", delay_lease_release)
    try:
        with child(settings) as process:
            lock_records._write_lock(settings.lock_path, process.pid, 0)
            started = time.monotonic()
            result = CliRunner().invoke(commands.app, ["stop", "--json"])
            assert time.monotonic() - started < 5, "stop must bound the lease drain"
            if release_after_exit:
                assert result.exit_code == 0, result.output
                assert json.loads(result.stdout) == {"ok": True}
                assert StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)
            else:
                assert result.exit_code == 3, result.output
                assert json.loads(result.stdout)["details"]["reason"] == "storage_still_owned"
                assert not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)
    finally:
        if timer is not None:
            timer.join(timeout=5)
        release()


def test_unreadable_instance_record_still_stops_verified_owner(settings, monkeypatch):
    from pathlib import Path

    original = Path.read_text

    def read(path, *args, **kwargs):
        if path == settings.lock_path:
            raise PermissionError("injected unreadable record")
        return original(path, *args, **kwargs)

    with child(settings, owner=True) as process:
        settings.lock_path.write_text("{}")
        monkeypatch.setattr(Path, "read_text", read)
        assert stopping._stop_configured_runtime(settings) is True
        process.wait(timeout=5)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows reaps exited processes immediately")
@pytest.mark.parametrize("instance_record", [False, True])
def test_unreaped_process_is_stopped_for_both_discovery_sources(settings, instance_record):
    with child(settings, owner=True) as process:
        if instance_record:
            lock_records._write_lock(settings.lock_path, process.pid, 0)
        process.kill()
        deadline = time.monotonic() + 5
        while psutil.Process(process.pid).status() != psutil.STATUS_ZOMBIE:
            assert time.monotonic() < deadline
            time.sleep(0.02)
        assert discovery._runtime_status(settings)["running"] is False
        assert stopping._stop_configured_runtime(settings) is True


def test_record_comparison_is_inside_publication_lock(settings, monkeypatch):
    from filelock import Timeout

    old = lock_records._write_lock(settings.lock_path, os.getpid(), 12345)
    original = lock_records._read_lock
    comparisons = []

    def read(path):
        # An independent publisher must be excluded between compare and unlink.
        with pytest.raises(Timeout):
            lock_records._record_publication_lock(path).acquire(timeout=0)
        comparisons.append(path)
        return original(path)

    monkeypatch.setattr(lock_records, "_read_lock", read)
    lock_records._remove_lock(settings.lock_path, expected=old)
    assert comparisons == [settings.lock_path]
    assert not settings.lock_path.exists()


@pytest.mark.parametrize("denied", [True, False])
def test_failed_stop_keeps_record_and_reports_actionable_reason(settings, monkeypatch, denied):
    record = {"pid": 424242, "port": 0, "process_started_at": 123.0, "process_start_marker": "original",
              "token": "must-never-be-in-diagnostics"}
    settings.lock_path.write_text(json.dumps(record))
    signals = []

    class Process:
        def __init__(self, pid):
            self.pid = pid

        def create_time(self):
            return 123.0

        def terminate(self):
            signals.append("terminate")
            if denied:
                raise psutil.AccessDenied(self.pid)

        def kill(self):
            signals.append("kill")
            if denied:
                raise psutil.AccessDenied(self.pid)

    from local_runtime.runtime import process_identity

    monkeypatch.setattr(process_identity, "process_start_marker", lambda pid: "original")
    monkeypatch.setattr(processes, "_is_process_alive", lambda _: True)
    monkeypatch.setattr(psutil, "Process", Process)
    monkeypatch.setattr(processes, "_wait_for_exit", lambda *_: False)
    result = CliRunner().invoke(commands.app, ["stop", "--json"])
    assert result.exit_code == 3
    assert signals == ["terminate", "kill"]
    assert json.loads(result.stdout)["details"]["reason"] == (
        "permission_denied" if denied else "process_survived"
    )
    assert record["token"] not in result.stdout
    assert lock_records._read_lock(settings.lock_path) == record
    assert json.loads(result.stdout)["retryable"] is False
    details = json.loads(result.stdout)["details"]
    if denied:
        assert "force_stop_target" not in details, "Force stop cannot bypass an OS permission refusal"
    else:
        assert details["force_stop_target"] == {"pid": 424242, "process_started_at": 123.0}


@pytest.mark.skipif(os.name == "nt", reason="POSIX reload supervisor signal fixture")
def test_descriptor_only_stop_retires_reload_supervisor_and_worker(settings, tmp_path):
    old_lock = tmp_path / "old-instance/runtime.lock"
    gate = tmp_path / "reload-ready.json"
    worker_program = """
import json, os, sys, time
from pathlib import Path
from local_runtime.runtime.ownership import StorageOwner
root, db, lock, gate = map(Path, sys.argv[1:])
with StorageOwner(data_root=root, database=db, runtime_lock=lock, scope_user_id='stop-user'):
    gate.write_text(json.dumps({'worker': os.getpid()}))
    time.sleep(90)
"""
    parent_program = """
import os, signal, subprocess, sys, time
from pathlib import Path
from local_runtime.cli.lock_records import _write_lock
root, db, lock, gate = map(Path, sys.argv[2:])
_write_lock(lock, os.getpid(), 0, reload=True)
worker = subprocess.Popen([sys.executable, '-c', sys.argv[1], str(root), str(db), str(lock), str(gate)])
def stop(*args):
    worker.terminate()
    worker.wait(timeout=5)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
try:
    time.sleep(90)
finally:
    if worker.poll() is None:
        worker.kill()
    worker.wait(timeout=5)
"""
    parent = subprocess.Popen([sys.executable, "-c", parent_program, worker_program,
                               str(settings.resolved_data_dir), str(settings.db_path),
                               str(old_lock), str(gate)])
    worker = None
    try:
        deadline = time.monotonic() + 10
        while not gate.exists():
            assert parent.poll() is None
            assert time.monotonic() < deadline
            time.sleep(0.02)
        worker = psutil.Process(json.loads(gate.read_text())["worker"])
        old_lock.unlink()
        status = discovery._runtime_status(settings)
        assert status["pid"] == parent.pid
        result = CliRunner().invoke(commands.app, ["stop", "--json"])
        assert result.exit_code == 0, result.output
        parent.wait(timeout=5)
        assert not worker.is_running() or worker.status() == psutil.STATUS_ZOMBIE
        assert StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path)
    finally:
        if parent.poll() is None:
            parent.terminate()
        parent.wait(timeout=8)
        if worker and worker.is_running():
            worker.kill()
