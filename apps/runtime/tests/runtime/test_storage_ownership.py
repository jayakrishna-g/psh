"""The storage writer lease survives client identity changes, not process death."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.runtime.ownership import StorageOwnedError, StorageOwner


def owner(root: Path, database: Path | None = None) -> StorageOwner:
    return StorageOwner(data_root=root, database=database or root / "cairnly.db")


def test_same_root_and_database_overrides_have_one_writer(tmp_path: Path) -> None:
    with owner(tmp_path / "data"):
        with pytest.raises(StorageOwnedError):
            owner(tmp_path / "data", tmp_path / "other.db").acquire()
        with pytest.raises(StorageOwnedError):
            owner(tmp_path / "other", tmp_path / "data/cairnly.db").acquire()
        with owner(tmp_path / "independent"):
            pass
    # A failed compound acquisition must release every lock it obtained.
    with owner(tmp_path / "other", tmp_path / "data/cairnly.db"):
        pass


def test_symlink_alias_cannot_open_second_writer(tmp_path: Path) -> None:
    root = tmp_path / "data"
    root.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(root, target_is_directory=True)
    with owner(root):
        with pytest.raises(StorageOwnedError):
            owner(alias).acquire()


def test_owner_metadata_is_not_a_lease_and_cleanup_is_generation_fenced(tmp_path: Path) -> None:
    first = owner(tmp_path)
    with first:
        assert StorageOwner.discover(tmp_path, tmp_path / "cairnly.db")["owner_id"] == first.owner_id
        descriptor = first.descriptor_paths[0]
        replacement = {**json.loads(descriptor.read_text()), "owner_id": "replacement"}
        descriptor.write_text(json.dumps(replacement))
    assert json.loads(descriptor.read_text())["owner_id"] == "replacement"
    with owner(tmp_path) as second:
        assert second.owner_id != first.owner_id


def test_crashed_process_releases_lease_with_stale_metadata(tmp_path: Path) -> None:
    script = """
import os, sys
from pathlib import Path
from local_runtime.runtime.ownership import StorageOwner
lease = StorageOwner(data_root=Path(sys.argv[1]), database=Path(sys.argv[1]) / 'cairnly.db')
lease.acquire()
print('owned', flush=True)
sys.stdin.read()
os._exit(1)
"""
    child = subprocess.Popen(
        [sys.executable, "-c", script, str(tmp_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert child.stdout is not None
        assert child.stdout.readline().strip() == "owned"
        with pytest.raises(StorageOwnedError):
            owner(tmp_path).acquire()
        # Crash the lease holder itself, bypassing all Python cleanup. Windows
        # venv python.exe may be a redirector whose child actually holds it.
        child.communicate(input="crash", timeout=5)
        assert child.returncode == 1
        with owner(tmp_path):
            pass
    finally:
        if child.poll() is None:
            child.kill()
        child.communicate(timeout=5)


def test_asgi_rejects_second_writer_before_initialization(runtime_settings, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from local_runtime import main

    def unexpected_init(*_args, **_kwargs):
        pytest.fail("A second writer reached database initialization")

    monkeypatch.setattr(main, "init_db", unexpected_init)
    with StorageOwner(
        data_root=runtime_settings.resolved_data_dir,
        database=runtime_settings.db_path,
    ):
        with pytest.raises(StorageOwnedError):
            with TestClient(main.create_runtime_app(runtime_settings)):
                pass


def test_failed_startup_closes_connections_and_releases_ownership(
    runtime_settings, monkeypatch
) -> None:
    from fastapi.testclient import TestClient
    from local_runtime import main

    closed = []
    actual_open = main.open_db
    actual_shutdown_transport = main.shutdown_runtime_transport

    async def tracked_shutdown_transport():
        await actual_shutdown_transport()
        closed.append("transport")

    async def tracked_open(*args, **kwargs):
        connection = await actual_open(*args, **kwargs)
        original_close = connection.close

        async def close():
            await original_close()
            closed.append(True)

        connection.close = close
        return connection

    async def corrupt_stream(*_args, **_kwargs):
        raise RuntimeError("injected corrupt stream database")

    monkeypatch.setattr(main, "shutdown_runtime_transport", tracked_shutdown_transport)
    monkeypatch.setattr(main, "open_db", tracked_open)
    monkeypatch.setattr(main.SqliteStreamSessionStore, "open", corrupt_stream)
    with TestClient(main.create_runtime_app(runtime_settings)) as client:
        assert client.get("/ready").status_code == 503
        assert client.get("/ready").json()["code"] == "runtime_storage_initialization_failed"
        assert closed == [True, "transport"]
        with pytest.raises(StorageOwnedError):
            StorageOwner(
                data_root=runtime_settings.resolved_data_dir, database=runtime_settings.db_path
            ).acquire()
    with StorageOwner(
        data_root=runtime_settings.resolved_data_dir,
        database=runtime_settings.db_path,
    ):
        pass


def test_cli_discovers_legacy_other_clients_owner(runtime_settings, monkeypatch):
    from local_runtime.cli import discovery, lock_records, probes

    actual_lock = runtime_settings.lock_path.with_name("other-client.lock")
    lock_records._write_lock(actual_lock, os.getpid(), 54321, db_path=runtime_settings.db_path)
    with StorageOwner(
        data_root=runtime_settings.resolved_data_dir,
        database=runtime_settings.db_path,
        runtime_lock=actual_lock,
    ) as lease:
        for path in lease.descriptor_paths:
            descriptor = json.loads(path.read_text())
            descriptor.pop("schema_version")  # Shipped pre-descriptor protocol.
            path.write_text(json.dumps(descriptor))
        monkeypatch.setattr(
            probes,
            "_fetch_health",
            lambda port: {
                "ok": True,
                "pid": os.getpid(),
                "storage_owner_id": lease.owner_id,
            },
        )
        status = discovery._runtime_status(runtime_settings)
        assert status["healthy"] and status["shared_runtime"]
        assert status["lock_path"] == str(actual_lock.resolve())


def test_unreachable_health_does_not_allow_signalling_reused_pid(runtime_settings, monkeypatch):
    import psutil
    from local_runtime.cli import probes, stopping
    from local_runtime.runtime import process_identity

    runtime_settings.lock_path.write_text(
        json.dumps({"pid": os.getpid(), "port": 54321, "process_start_marker": "previous-boot:1"})
    )
    monkeypatch.setattr(process_identity, "process_start_marker", lambda _pid: "current-boot:2")
    monkeypatch.setattr(probes, "_fetch_health", lambda port: None)
    monkeypatch.setattr(
        psutil.Process, "terminate", lambda self: pytest.fail("signalled reused PID")
    )
    assert stopping._stop_existing(runtime_settings.lock_path)
    assert not runtime_settings.lock_path.exists()


def test_cli_cannot_stop_another_instances_storage_owner(runtime_settings, monkeypatch):
    from local_runtime.cli import discovery, stopping

    monkeypatch.setattr(discovery, "_runtime_status", lambda _: {"shared_runtime": True})
    monkeypatch.setattr(stopping, "_stop_existing", lambda _: pytest.fail("stopped another instance"))
    assert not stopping._stop_configured_runtime(runtime_settings)


async def test_database_rebuild_cannot_bypass_live_storage_ownership(runtime_settings):
    from local_runtime.persistence.sql.rebuild import rebuild_database_from_chat_files

    with StorageOwner(data_root=runtime_settings.resolved_data_dir, database=runtime_settings.db_path):
        with pytest.raises(StorageOwnedError):
            await rebuild_database_from_chat_files(
                data_root=runtime_settings.resolved_data_dir, db_path=runtime_settings.db_path,
                owner_user_id="user", workspaces=[], confirmed=True,
            )
        assert not runtime_settings.db_path.exists()


def test_owner_rejects_database_hardlinks(tmp_path):
    database = tmp_path / "original.db"
    database.write_bytes(b"preserve database")
    (tmp_path / "alias.db").hardlink_to(database)
    with pytest.raises(ValueError, match="hard-linked"):
        owner(tmp_path, database).acquire()
    assert database.read_bytes() == b"preserve database"


def test_startup_ownership_error_identifies_the_blocking_process(runtime_settings, monkeypatch):
    from fastapi.testclient import TestClient
    from local_runtime import main

    blocking_lock = runtime_settings.lock_path.with_name("legacy.lock")

    def refuse_legacy_writer(_settings):
        raise StorageOwnedError(blocking_lock, {"pid": 4242})

    monkeypatch.setattr(main, "assert_no_legacy_writer", refuse_legacy_writer)
    with TestClient(main.create_runtime_app(runtime_settings)) as client:
        response = client.get("/ready")
        assert response.status_code == 503
        error = response.json()
        assert error["code"] == "runtime_storage_initialization_failed"
        assert error["details"]["owner_pid"] == 4242
        assert error["details"]["owner_lock"] == str(blocking_lock)


def test_competing_lease_aware_launcher_is_not_mistaken_for_a_legacy_writer(runtime_settings, monkeypatch):
    from local_runtime.cli import processes, stopping
    from local_runtime.runtime.ownership import assert_no_legacy_writer

    other = runtime_settings.lock_path.with_name("other-starting.lock")
    recorded = {"pid": os.getpid() + 1, "db_path": str(runtime_settings.db_path), "storage_owner_protocol": 1}
    other.write_text(json.dumps(recorded))
    monkeypatch.setattr(stopping, "_database_runtime_lock_paths", lambda _: [other])
    monkeypatch.setattr(processes, "_is_process_alive", lambda _: True)
    assert_no_legacy_writer(runtime_settings)
    recorded.pop("storage_owner_protocol")
    other.write_text(json.dumps(recorded))
    with pytest.raises(StorageOwnedError):
        assert_no_legacy_writer(runtime_settings)
