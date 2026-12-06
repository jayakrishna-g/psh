"""Rebuild failures must remain actionable without damaging the installed DB."""

from __future__ import annotations

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

import psutil
import pytest
from local_runtime.cli import commands
from local_runtime.persistence.sql import rebuild
from local_runtime.settings import RuntimeSettings
from typer.testing import CliRunner


@pytest.fixture
def existing_database(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("CAIRNLY_", "RUNTIME_", "PYAPP")) or key in {
            "DB_PATH", "AUTH_PATH", "LOCK_PATH", "SCOPE_USER_ID",
        }:
            monkeypatch.delenv(key)
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    monkeypatch.setenv("CAIRNLY_LOG_DIR", str(tmp_path / "logs"))
    # Actual process ownership has separate tests. This fixture has no daemon.
    monkeypatch.setattr(psutil, "process_iter", lambda: iter(()))
    settings = RuntimeSettings(
        _env_file=None, dev_mode=True, scope_user_id="rebuild-user",
        db_path=tmp_path / "data/rebuild-user/cairnly.db",
        lock_path=tmp_path / "runtime/runtime.lock",
    )
    settings.db_path.parent.mkdir(parents=True)
    with closing(sqlite3.connect(settings.db_path)) as connection, connection:
        connection.execute("CREATE TABLE retained (value TEXT)")
        connection.execute("INSERT INTO retained VALUES ('original user state')")
    original = settings.db_path.read_bytes()
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kwargs: settings)
    yield settings, original
    assert settings.db_path.read_bytes() == original
    assert not list(settings.db_path.parent.glob("*.pre-rebuild-*.bak"))
    assert not (settings.db_path.parent / ".cairnly.db.rebuild.tmp").exists()


def invoke_rebuild(request):
    return CliRunner().invoke(commands.app, [
        "rebuild-database", "--request", str(request), "--confirm-data-loss", "--json",
    ])


@pytest.mark.parametrize("failure", ["missing", "directory", "malformed", "schema", "encoding", "denied"])
def test_invalid_rebuild_request_is_rejected_before_runtime_access(
    existing_database, tmp_path, monkeypatch, failure
):
    request = tmp_path / "request.json"
    if failure == "directory":
        request.mkdir()
    elif failure != "missing":
        request.write_bytes({
            "malformed": b"{", "schema": b'{"workspaces": 42}',
            "encoding": b"\xff", "denied": b'{"workspaces": []}',
        }[failure])
    if failure == "denied":
        read = Path.read_text

        def denied(path, *args, **kwargs):
            if path == request:
                raise PermissionError("request is unreadable")
            return read(path, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", denied)

    def unexpected_runtime_access(**kwargs):
        pytest.fail("invalid request must not access or stop a Runtime")

    monkeypatch.setattr(commands, "RuntimeSettings", unexpected_runtime_access)
    result = invoke_rebuild(request)
    assert result.exit_code == 2, result.output
    assert result.stdout == ""
    assert json.loads(result.stderr)["error"] == "invalid_rebuild_request"


def test_rebuild_lock_permission_failure_is_structured_and_preserves_database(
    existing_database, tmp_path, monkeypatch
):
    settings, _ = existing_database
    request = tmp_path / "request.json"
    request.write_text('{"workspaces": []}')
    migration_lock = settings.db_path.parent / ".migration.lock"
    original_open = os.open

    def denied(path, *args, **kwargs):
        if Path(os.fsdecode(path)) == migration_lock:
            raise PermissionError("migration lock is read-only")
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", denied)
    result = invoke_rebuild(request)
    assert result.exit_code == 1, result.output
    assert result.stdout == ""
    payload = json.loads(result.stderr)
    assert payload["error"] == "database_rebuild_failed"
    assert "migration lock is read-only" in payload["message"]


@pytest.mark.parametrize("error,code", [
    (rebuild.DatabaseFilesInUseError("database is in use"), "database_files_in_use"),
    (RuntimeError("candidate could not be built"), "database_rebuild_failed"),
])
def test_rebuild_service_failures_preserve_cli_error_contract(
    existing_database, tmp_path, monkeypatch, error, code
):
    request = tmp_path / "request.json"
    request.write_text('{"workspaces": []}')

    async def fail_rebuild(**kwargs):
        raise error

    # Storage preservation itself is exercised by tests/persistence/test_db_rebuild.
    # Here the public rebuild service fails so the client-facing protocol is tested.
    monkeypatch.setattr(rebuild, "rebuild_database_from_chat_files", fail_rebuild)
    result = invoke_rebuild(request)
    assert result.exit_code == 1, result.output
    assert result.stdout == ""
    assert json.loads(result.stderr)["error"] == code
