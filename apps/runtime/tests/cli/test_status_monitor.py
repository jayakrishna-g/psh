"""Status stays cheap and observes live state without owning daemon lifecycle."""

import json
import subprocess
import sys
from types import SimpleNamespace

import httpx2
from local_runtime.cli import commands, discovery, lock_records, processes
from local_runtime.runtime.ownership import StorageOwner
from typer.testing import CliRunner


def test_cli_import_does_not_load_server_or_chat_stack():
    result = subprocess.run(
        [sys.executable, "-c", "import local_runtime.cli; import sys, json; print(json.dumps(sorted(sys.modules)))"],
        capture_output=True, text=True, check=True,
    )
    modules = json.loads(result.stdout)
    assert not set(modules).intersection({
        "uvicorn", "pydantic_ai", "local_runtime.auth.facade",
        "local_runtime.persistence.scope_migration", "local_runtime.persistence.sql.rebuild",
    })


def test_watch_emits_one_fresh_snapshot_per_request_and_exits_on_eof(monkeypatch):
    snapshots = iter([
        {"running": True, "healthy": True, "ready": True, "token": "first"},
        {"running": False, "healthy": False},
    ])
    monkeypatch.setattr(discovery, "_runtime_status", lambda *a, **kw: next(snapshots))
    result = CliRunner().invoke(commands.app, ["status", "--watch", "--json"], input="\n\n")
    assert result.exit_code == 0, result.output
    assert [json.loads(line) for line in result.stdout.splitlines()] == [
        {"running": True, "healthy": True, "ready": True, "token": "first"},
        {"running": False, "healthy": False, "ready": False},
    ]


def test_watch_preserves_ownership_rejection(monkeypatch):
    monkeypatch.setattr(discovery, "_runtime_status", lambda *a, **kw: {
        "running": True, "ready": True, "storage_conflict": True,
    })
    result = CliRunner().invoke(commands.app, ["status", "--watch", "--json"], input="\n")
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert payload["ready"] is False
    assert payload["ready_error"]["error"] == "runtime_storage_owned"


def test_watch_rejects_invalid_requests(monkeypatch):
    monkeypatch.setattr(discovery, "_runtime_status", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("queried")))
    result = CliRunner().invoke(commands.app, ["status", "--watch", "--json"], input="unexpected\n")
    assert result.exit_code == 2


def test_watch_reuses_and_closes_its_http_transport(monkeypatch, tmp_path):
    calls = []

    def respond(request):
        calls.append(request.url.path)
        return httpx2.Response(200, json={"ok": True, "pid": 777})

    client = httpx2.Client(transport=httpx2.MockTransport(respond), trust_env=False)
    created = []

    def create_client(**kwargs):
        assert kwargs["trust_env"] is False
        created.append(client)
        return client

    monkeypatch.setattr(httpx2, "Client", create_client)
    monkeypatch.setattr(httpx2, "get", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("one-shot HTTP client")))
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **kw: SimpleNamespace(
        resolved_data_dir=tmp_path, db_path=tmp_path / "db", lock_path=tmp_path / "lock",
    ))
    monkeypatch.setattr(StorageOwner, "discover", lambda *a: None)
    monkeypatch.setattr(lock_records, "_read_lock", lambda *a: {"pid": 777, "port": 1234})
    monkeypatch.setattr(processes, "_is_process_alive", lambda *a: True)
    result = CliRunner().invoke(commands.app, ["status", "--watch", "--json"], input="\n\n\n")
    assert result.exit_code == 0, result.exception
    snapshots = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(snapshots) == 3, "each request must emit a status snapshot"
    assert [snapshot["ready"] for snapshot in snapshots] == [True, True, True]
    assert calls == ["/health", "/ready"] * 3
    assert created == [client]
    assert client.is_closed
