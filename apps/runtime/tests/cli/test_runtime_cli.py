"""Tests for runtime CLI lock-backed status and stop commands."""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx2
import psutil
import pytest
import uvicorn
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
    serving,
    stopping,
)
from local_runtime.persistence.sql import rebuild
from local_runtime.persistence.sql.auth_token_store import AuthTokenStore
from local_runtime.persistence.sql.session import create_engine, create_session_factory
from local_runtime.runtime.log_files import StdioLogRotator
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version


@pytest.fixture(autouse=True)
def _isolate_runtime_logs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(tmp_path / "runtime-logs"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime-home"))


def _make_settings(tmp_path: Path, *, scope_user_id: str = "test-user") -> RuntimeSettings:
    return RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="test-user",
        default_user_email=None,
        default_cwd=tmp_path,
        db_path=tmp_path / "test.db",
        lock_path=tmp_path / "runtime.lock",
        scope_user_id=scope_user_id,
    )


def _healthy_status(
    *,
    port: int = 5511,
    pid: int = 4242,
    version: str | None = None,
    token: str | None = "transport-token",
) -> dict[str, object]:
    payload: dict[str, object] = {
        "running": True,
        "healthy": True,
        "port": port,
        "pid": pid,
        "version": version or get_runtime_version(),
        "variant": VARIANT.get("variant", "prod"),
        "api_version": RUNTIME_API_VERSION,
    }
    if token is not None:
        payload["token"] = token
    return payload


def test_lightweight_cli_import_defers_auth_and_database_rebuild_stacks() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; import local_runtime.cli; "
                "assert 'local_runtime.auth.facade' not in sys.modules; "
                "assert 'local_runtime.persistence.sql.rebuild' not in sys.modules"
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr


def test_runtime_status_reports_running_daemon_from_lock(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 4242, "port": 5100, "version": "0.3.0"}),
        encoding="utf-8",
    )

    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: pid == 4242)
    monkeypatch.setattr(
        probes,
        "_fetch_health",
        lambda port: {"ok": True, "version": "0.4.0"} if port == 5100 else None,
    )

    payload = discovery._runtime_status(settings)

    assert payload.pop("startup")["phase"] == "initializing"
    assert payload == {
        "running": True,
        "pid": 4242,
        "port": 5100,
        "lock_path": str(settings.lock_path),
        "record_source": "instance",
        "version": "0.4.0",
        "variant": VARIANT.get("variant", "prod"),
        "remote_bootstrap_capabilities": ["remote-up", "stage-auth", "remote-connect"],
        "remote_bootstrap_protocol_version": discovery.REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
        "api_version": RUNTIME_API_VERSION,
        "healthy": True,
    }


def test_runtime_status_advertises_remote_bootstrap_capabilities(tmp_path: Path) -> None:
    payload = discovery._runtime_status(_make_settings(tmp_path))

    assert payload["remote_bootstrap_capabilities"] == [
        "remote-up",
        "stage-auth",
        "remote-connect",
    ]
    assert (
        payload["remote_bootstrap_protocol_version"]
        == discovery.REMOTE_BOOTSTRAP_PROTOCOL_VERSION
    )


def test_runtime_failure_diagnostics_are_bounded_and_redacted(tmp_path: Path) -> None:
    settings = _make_settings(tmp_path)
    settings.runtime_logs_dir.mkdir(parents=True, exist_ok=True)
    secret = "opaque-session-token-that-must-not-leave-the-host"
    settings.runtime_log_path.write_text(
        ("old line\n" * 5_000) + f"Authorization: Bearer {secret}\nlatest failure\n",
        encoding="utf-8",
    )
    (settings.runtime_logs_dir / "server.log").write_text(
        f'session_token="{secret}"\nserver failed\n',
        encoding="utf-8",
    )

    diagnostics = runtime_logs._runtime_failure_diagnostics(settings)

    assert [item["source"] for item in diagnostics] == ["runtime.log", "server.log"]
    runtime_log = diagnostics[0]
    assert runtime_log["truncated"] is True
    assert len(str(runtime_log["content"]).encode("utf-8")) <= (
        runtime_logs.REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES
    )
    assert not str(runtime_log["content"]).startswith("e\n")
    assert secret not in json.dumps(diagnostics)
    assert "Authorization: [redacted]" in str(runtime_log["content"])
    assert '[redacted]' in str(diagnostics[1]["content"])


def test_runtime_readiness_probe_preserves_structured_terminal_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_get(url: str, **_kwargs: object) -> httpx2.Response:
        return httpx2.Response(
            503,
            json={
                "code": "migration_failed_terminal",
                "message": "Runtime data migration failed.",
                "request_id": "request-123",
                "details": {"last_error": "table prompt_queue already exists"},
            },
            request=httpx2.Request("GET", url),
        )

    monkeypatch.setattr(httpx2.Client, "get", lambda _self, *args, **kwargs: fake_get(*args, **kwargs))

    assert probes._fetch_runtime_readiness(5511) == (
        False,
        {
            "ok": False,
            "error": "migration_failed_terminal",
            "message": "Runtime data migration failed.",
            "retryable": False,
            "request_id": "request-123",
            "details": {"last_error": "table prompt_queue already exists"},
        },
    )


def test_runtime_status_removes_stale_lock(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 9999, "port": 6100, "version": "0.3.0"}),
        encoding="utf-8",
    )

    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    payload = discovery._runtime_status(settings)

    assert payload["running"] is False
    assert payload["healthy"] is False
    assert payload["pid"] is None
    assert payload["port"] is None
    assert settings.lock_path.exists() is False


def test_write_lock_includes_runtime_client_identity(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    lock_path = tmp_path / "runtime.lock"
    monkeypatch.setenv("CAIRNLY_RUNTIME_CLIENT_ID", "desktop")
    monkeypatch.setenv("CAIRNLY_RUNTIME_CLIENT_UID", "desktop-profile-123")
    monkeypatch.setenv("CAIRNLY_RUNTIME_CLIENT_UID_HASH", "abc123def4567890")
    monkeypatch.setenv("CAIRNLY_RUNTIME_INSTANCE_ID", "instance123")
    monkeypatch.setenv("PYAPP", "/tmp/staged-runtime")

    db_path = tmp_path / "cairnly.db"
    lock_records._write_lock(
        lock_path,
        4242,
        6123,
        token="runtime-token",
        reload=True,
        scope_user_id="user-1",
        db_path=db_path,
    )

    payload = json.loads(lock_path.read_text(encoding="utf-8"))
    assert payload["pid"] == 4242
    assert payload["port"] == 6123
    assert payload["token"] == "runtime-token"
    assert payload["client_id"] == "desktop"
    assert payload["client_uid"] == "desktop-profile-123"
    assert payload["client_uid_hash"] == "abc123def4567890"
    assert payload["runtime_instance_id"] == "instance123"
    assert payload["pyapp_launcher"] == "/tmp/staged-runtime"
    assert payload["reload"] is True
    assert payload["scope_user_id"] == "user-1"
    assert payload["db_path"] == str(db_path.resolve())


def test_write_lock_marks_reload_supervisor(tmp_path: Path) -> None:
    lock_path = tmp_path / "runtime.lock"

    lock_records._write_lock(lock_path, 4242, 6123, reload=True)

    payload = json.loads(lock_path.read_text(encoding="utf-8"))
    assert payload["pid"] == 4242
    assert payload["reload"] is True


def test_fetch_health_ignores_proxy_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    class HealthHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path != "/health":
                self.send_response(404)
                self.end_headers()
                return
            body = b'{"ok": true, "pid": 1234, "version": "test"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), HealthHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)

    try:
        assert probes._fetch_health(server.server_port) == {
            "ok": True,
            "pid": 1234,
            "version": "test",
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_runtime_stop_command_shuts_down_via_http_and_clears_lock(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Graceful path: /health confirms our pid, POST shutdown, daemon exits, lock cleared."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 7777, "port": 6200, "version": "0.3.0"}),
        encoding="utf-8",
    )

    process_alive = True
    posted: list[str] = []

    def fake_post(url: str, **_kwargs: object) -> object:
        nonlocal process_alive
        posted.append(url)
        process_alive = False  # daemon honors the in-band shutdown request

        class _Resp:
            status_code = 200

        return _Resp()

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: process_alive)
    # /health confirms the port belongs to our pid, so the POST path is taken.
    monkeypatch.setattr(probes, "_fetch_health", lambda port: {"ok": True, "pid": 7777})
    # Capture a process handle before graceful shutdown, just as production
    # does to prevent escalation from targeting a subsequently reused PID.
    monkeypatch.setattr(psutil, "Process", lambda pid: object())
    monkeypatch.setattr(time, "sleep", lambda *_args, **_kwargs: None)

    result = stopping._stop_existing(settings.lock_path)

    assert result is True
    assert posted == ["http://127.0.0.1:6200/api/runtime/shutdown"]
    assert settings.lock_path.exists() is False


def test_runtime_stop_clears_stale_lock_without_touching_reused_port_or_pid(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Proven PID reuse clears the record without touching either process."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 7777, "port": 6200, "version": "0.3.0"}),
        encoding="utf-8",
    )

    posted: list[str] = []
    killed: list[str] = []

    def fake_post(url: str, **_kwargs: object) -> object:
        posted.append(url)

        class _Resp:
            status_code = 200

        return _Resp()

    class FakeProc:
        def __init__(self, pid: int) -> None:
            self.pid = pid

        def terminate(self) -> None:
            killed.append("terminate")

        def kill(self) -> None:
            killed.append("kill")

    # PID 7777 is alive (reused), but the port is served by a *different* runtime.
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: True)
    monkeypatch.setattr(probes, "_fetch_health", lambda port: {"ok": True, "pid": 9999})
    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))
    monkeypatch.setattr(psutil, "Process", FakeProc)

    monkeypatch.setattr(stopping, "recorded_process_matches", lambda *_: False)

    result = stopping._stop_existing(settings.lock_path)

    assert result is True
    assert posted == []  # never POSTed to the unrelated runtime's port
    assert killed == []  # never killed the reused PID
    assert settings.lock_path.exists() is False


def test_runtime_stop_escalates_to_psutil_when_health_unreachable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A hung daemon (pid alive, /health unreachable) must still be stopped:
    skip the port POST (can't confirm identity) and escalate via psutil."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 8888, "port": 6300, "version": "0.3.0", "process_started_at": 123.0, "process_start_marker": "original"}),
        encoding="utf-8",
    )

    state = {"alive": True}
    posted: list[str] = []
    killed: list[str] = []

    def fake_post(url: str, **_kwargs: object) -> object:
        posted.append(url)

        class _Resp:
            status_code = 200

        return _Resp()

    class FakeProc:
        def __init__(self, pid: int) -> None:
            self.pid = pid

        def create_time(self) -> float:
            return 123.0

        def terminate(self) -> None:
            killed.append("terminate")
            state["alive"] = False

        def kill(self) -> None:
            killed.append("kill")
            state["alive"] = False

    from local_runtime.runtime import process_identity

    monkeypatch.setattr(process_identity, "process_start_marker", lambda pid: "original")
    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))
    monkeypatch.setattr(psutil, "Process", FakeProc)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: state["alive"])
    # /health unreachable (hung daemon) → health_pid is None.
    monkeypatch.setattr(probes, "_fetch_health", lambda port: None)
    monkeypatch.setattr(processes, "_wait_for_exit", lambda pid, timeout: not state["alive"])

    result = stopping._stop_existing(settings.lock_path)

    assert result is True
    assert posted == []  # no POST when /health can't confirm the port is ours
    assert killed == ["terminate"]
    assert settings.lock_path.exists() is False


@pytest.mark.parametrize("identity", ["legacy_missing", "malformed", "access_denied"])
def test_unreachable_health_never_authorizes_signalling_an_unverified_process(
    monkeypatch, tmp_path, identity, capsys,
):
    settings = _make_settings(tmp_path)
    record = {"pid": 8888, "port": 6300}
    if identity != "legacy_missing":
        record["process_started_at"] = 123.0
    if identity == "malformed":
        record["process_started_at"] = "invalid"
    settings.lock_path.write_text(json.dumps(record))
    signals = []

    class UnverifiedProcess:
        def __init__(self, pid):
            self.pid = pid

        def create_time(self):
            if identity == "access_denied":
                raise psutil.AccessDenied(self.pid)
            return 456.0

        def terminate(self):
            signals.append("terminate")

        def kill(self):
            signals.append("kill")

    monkeypatch.setattr(processes, "_is_process_alive", lambda _pid: True)
    monkeypatch.setattr(probes, "_fetch_health", lambda _port: None)
    monkeypatch.setattr(psutil, "Process", UnverifiedProcess)
    with pytest.raises(daemon_ops.DaemonCommandError) as error:
        stopping._stop_existing(settings.lock_path)
    assert error.value.payload["details"]["pid"] == 8888
    assert signals == [] and json.loads(settings.lock_path.read_text()) == record
    assert "Cannot verify daemon identity" in str(error.value)


def test_runtime_stop_targets_reload_supervisor_for_descendant_worker(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 1111, "port": 6300, "version": "0.5.0", "reload": True}),
        encoding="utf-8",
    )

    state = {"alive": True}
    posted: list[str] = []
    terminated: list[int] = []

    def fake_post(url: str, **_kwargs: object) -> object:
        posted.append(url)

        class _Resp:
            status_code = 200

        return _Resp()

    class FakeProcess:
        def __init__(self, pid: int) -> None:
            self.pid = pid

        def parents(self) -> list[object]:
            assert self.pid == 2222
            return [type("Parent", (), {"pid": 1111})()]

        def terminate(self) -> None:
            assert self.pid == 1111
            terminated.append(self.pid)
            state["alive"] = False

        def kill(self) -> None:
            raise AssertionError("reload supervisor should exit after terminate")

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))
    monkeypatch.setattr(psutil, "Process", FakeProcess)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: state["alive"])
    monkeypatch.setattr(probes, "_fetch_health", lambda port: {"ok": True, "pid": 2222})
    monkeypatch.setattr(processes, "_wait_for_exit", lambda pid, timeout: not state["alive"])

    result = stopping._stop_existing(settings.lock_path)

    assert result is True
    assert posted == ["http://127.0.0.1:6300/api/runtime/shutdown"]
    assert terminated == [1111]
    assert settings.lock_path.exists() is False


def test_database_rebuild_stops_every_runtime_lock_for_same_database(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path)
    instances = tmp_path / "runtime-home" / "instances"
    same_db_lock = instances / "older-version" / "runtime.lock"
    other_db_lock = instances / "other-user" / "runtime.lock"
    same_db_lock.parent.mkdir(parents=True)
    other_db_lock.parent.mkdir(parents=True)
    same_db_lock.write_text(
        json.dumps({"pid": 1111, "port": 6111, "db_path": str(settings.db_path)}),
        encoding="utf-8",
    )
    other_db_lock.write_text(
        json.dumps({"pid": 2222, "port": 6222, "db_path": str(tmp_path / "other.db")}),
        encoding="utf-8",
    )
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    failed = stopping._stop_database_runtime_instances(settings)

    assert failed == []
    assert set(stopped) == {settings.lock_path, same_db_lock}


def test_migration_handover_stops_only_older_runtime_for_same_database(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path)
    instances = tmp_path / "runtime-home" / "instances"
    older_lock = instances / "older-version" / "runtime.lock"
    same_version_lock = instances / "same-version" / "runtime.lock"
    other_db_lock = instances / "other-database" / "runtime.lock"
    for lock_path in (older_lock, same_version_lock, other_db_lock):
        lock_path.parent.mkdir(parents=True)

    older_lock.write_text(
        json.dumps(
            {
                "pid": 1111,
                "port": 6111,
                "version": "older",
                "db_path": str(settings.db_path),
            }
        ),
        encoding="utf-8",
    )
    same_version_lock.write_text(
        json.dumps(
            {
                "pid": 2222,
                "port": 6222,
                "version": get_runtime_version(),
                "db_path": str(settings.db_path),
            }
        ),
        encoding="utf-8",
    )
    other_db_lock.write_text(
        json.dumps(
            {
                "pid": 3333,
                "port": 6333,
                "version": "older",
                "db_path": str(tmp_path / "other.db"),
            }
        ),
        encoding="utf-8",
    )
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    failed = stopping._stop_database_runtime_instances(
        settings,
        exclude_lock_path=settings.lock_path,
        preserve_version=get_runtime_version(),
    )

    assert failed == []
    assert stopped == [older_lock]


def test_prepare_database_migration_fails_when_stale_runtime_survives(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path)
    stale_lock = tmp_path / "runtime-home" / "instances" / "older" / "runtime.lock"
    monkeypatch.setattr(
        stopping,
        "_stop_database_runtime_instances",
        lambda _settings, **_kwargs: [stale_lock],
    )

    with pytest.raises(PermissionError, match="before database migration"):
        stopping._prepare_database_migration(settings)


def test_database_rebuild_matches_legacy_lock_by_verified_user_scope(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path, scope_user_id="user-1")
    legacy_lock = tmp_path / "runtime-home" / "instances" / "legacy" / "runtime.lock"
    legacy_lock.parent.mkdir(parents=True)
    legacy_lock.write_text(json.dumps({"pid": 3333, "port": 6333}), encoding="utf-8")
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: pid == 3333)
    monkeypatch.setattr(
        probes,
        "_fetch_health",
        lambda port: {"ok": True, "pid": 3333, "scope_user_id": "user-1"},
    )
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    stopping._stop_database_runtime_instances(settings)

    assert set(stopped) == {settings.lock_path, legacy_lock}


def test_runtime_restart_accepts_user_id(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, object] = {}

    def fake_ensure(settings: RuntimeSettings, **kwargs) -> dict:
        seen["scope_user_id"] = settings.scope_user_id
        seen["restart"] = kwargs["restart"]
        return {"ok": True, "ready": True}

    monkeypatch.setattr(lifecycle, "_ensure_runtime", fake_ensure)

    # Invoke via Typer CLI
    from typer.testing import CliRunner

    runner = CliRunner()
    result = runner.invoke(commands.app, ["restart", "--user-id", "scoped-user"])

    assert result.exit_code == 0
    assert seen["scope_user_id"] == "scoped-user"
    assert seen["restart"] is True


def test_rebuild_database_cli_requires_confirmation(tmp_path: Path) -> None:
    from typer.testing import CliRunner

    request_path = tmp_path / "rebuild-request.json"
    request_path.write_text(
        json.dumps({"owner_user_id": None, "workspaces": []}),
        encoding="utf-8",
    )

    result = CliRunner().invoke(
        commands.app,
        ["rebuild-database", "--request", str(request_path), "--json"],
    )

    assert result.exit_code == 2
    assert json.loads(result.stderr)["error"] == "confirmation_required"


def test_rebuild_database_cli_forwards_confirmed_manifest(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    settings = _make_settings(tmp_path)
    request_path = tmp_path / "rebuild-request.json"
    request_path.write_text(
        json.dumps(
            {
                "owner_user_id": "user-1",
                "workspaces": [
                    {
                        "workspace_id": "ws-1",
                        "workspace_root": str(tmp_path / "workspace"),
                        "workspace_key": "local://workspace",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    captured: dict[str, object] = {}

    class FakeResult:
        def model_dump(self, **_kwargs: object) -> dict[str, object]:
            return {
                "preserved_database_path": str(tmp_path / "cairnly.db.bak"),
                "recovered_workspace_count": 1,
                "recovered_chat_count": 2,
                "recovered_segment_count": 3,
                "skipped_chat_count": 0,
                "chat_recovery_deferred": False,
            }

    async def fake_rebuild(**kwargs: object) -> FakeResult:
        captured.update(kwargs)
        return FakeResult()

    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: {"running": False},
    )
    monkeypatch.setattr(
        rebuild,
        "rebuild_database_from_chat_files",
        fake_rebuild,
    )

    result = CliRunner().invoke(
        commands.app,
        [
            "rebuild-database",
            "--request",
            str(request_path),
            "--confirm-data-loss",
            "--json",
        ],
    )

    assert result.exit_code == 0, result.output
    assert captured["confirmed"] is True
    assert captured["owner_user_id"] == "user-1"
    assert len(captured["workspaces"]) == 1
    assert json.loads(result.stdout)["recovered_chat_count"] == 2


def test_rebuild_database_cli_aborts_when_matching_runtime_cannot_stop(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    settings = _make_settings(tmp_path)
    request_path = tmp_path / "rebuild-request.json"
    request_path.write_text(
        json.dumps({"owner_user_id": None, "workspaces": []}),
        encoding="utf-8",
    )
    monkeypatch.setattr(commands, "RuntimeSettings", lambda **_kwargs: settings)
    monkeypatch.setattr(
        stopping,
        "_stop_database_runtime_instances",
        lambda _settings: [settings.lock_path],
    )
    monkeypatch.setattr(
        rebuild,
        "rebuild_database_from_chat_files",
        lambda **_kwargs: pytest.fail("rebuild must not start while runtime is alive"),
    )

    result = CliRunner().invoke(
        commands.app,
        [
            "rebuild-database",
            "--request",
            str(request_path),
            "--confirm-data-loss",
            "--json",
        ],
    )

    assert result.exit_code == 1
    assert json.loads(result.stderr)["error"] == "runtime_still_running"


def test_stage_auth_persists_token_in_scoped_store_without_echoing_it(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    runner = CliRunner()
    result = runner.invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout) == {
        "ok": True,
        "user_id": "scoped-user",
        "reloaded": False,
    }
    assert "opaque-session-token" not in result.output
    if sys.platform != "win32":
        scoped_dir = tmp_path / "scoped-user"
        assert stat.S_IMODE(scoped_dir.stat().st_mode) == 0o700

    async def load_payload() -> dict[str, object] | None:
        engine = await create_engine(tmp_path / "scoped-user" / "cairnly.db")
        try:
            store = AuthTokenStore(create_session_factory(engine))
            return await store.load()
        finally:
            await engine.dispose()

    payload = asyncio.run(load_payload())
    assert payload == {
        "session_token": "opaque-session-token",
        "access_token": "opaque-session-token",
        "provider": "supabase",
    }


def test_stage_auth_reloads_a_running_scoped_daemon(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(),
    )
    monkeypatch.setattr(
        lock_records,
        "_read_lock",
        lambda _lock_path: {"token": "transport-token"},
    )
    monkeypatch.setattr(
        probes,
        "_wait_for_runtime_readiness",
        lambda _port, _timeout: (True, None),
    )
    posted: list[tuple[str, dict[str, object]]] = []

    class _Response:
        status_code = 200

        def raise_for_status(self) -> None:
            return None

    def fake_post(url: str, **kwargs: object) -> _Response:
        posted.append((url, kwargs))
        return _Response()

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["reloaded"] is True
    assert posted == [
        (
            "http://127.0.0.1:5511/api/auth/reload-session",
            {
                "headers": {"Authorization": "Bearer transport-token"},
            },
        )
    ]
    assert "opaque-session-token" not in result.output


def test_stage_auth_stops_legacy_daemon_when_reload_route_is_missing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(),
    )
    monkeypatch.setattr(
        lock_records,
        "_read_lock",
        lambda _lock_path: {"token": "transport-token"},
    )
    monkeypatch.setattr(
        probes,
        "_wait_for_runtime_readiness",
        lambda _port, _timeout: (True, None),
    )
    stopped: list[Path] = []

    def fake_stop_existing(lock_path: Path) -> bool:
        stopped.append(lock_path)
        return True

    monkeypatch.setattr(stopping, "_stop_existing", fake_stop_existing)

    def fake_post(url: str, **_kwargs: object) -> httpx2.Response:
        return httpx2.Response(
            404,
            request=httpx2.Request("POST", url),
        )

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout) == {
        "ok": True,
        "user_id": "scoped-user",
        "reloaded": False,
    }
    assert len(stopped) == 1
    assert stopped[0].name == "runtime.lock"
    assert "opaque-session-token" not in result.output


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_stage_auth_preserves_terminal_runtime_readiness_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    newline: str,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    settings = RuntimeSettings(scope_user_id="scoped-user")
    settings.runtime_logs_dir.mkdir(parents=True, exist_ok=True)
    log_content = f"migration traceback{newline}"
    settings.runtime_log_path.write_bytes(log_content.encode("utf-8"))
    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: _healthy_status())
    monkeypatch.setattr(
        lock_records,
        "_read_lock",
        lambda _lock_path: {"token": "transport-token"},
    )
    monkeypatch.setattr(
        probes,
        "_wait_for_runtime_readiness",
        lambda _port, _timeout: (
            False,
            {
                "ok": False,
                "error": "migration_failed_terminal",
                "message": "Runtime data migration failed.",
                "retryable": False,
                "request_id": "request-123",
                "details": {"last_error": "table prompt_queue already exists"},
            },
        ),
    )

    def unexpected_post(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("auth reload must not run before runtime readiness")

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: unexpected_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 3
    payload = json.loads(result.stderr)
    assert payload == {
        "ok": False,
        "error": "migration_failed_terminal",
        "message": "Runtime data migration failed.",
        "retryable": False,
        "request_id": "request-123",
        "details": {"last_error": "table prompt_queue already exists"},
        "runtime_diagnostics": [{
            "source": "runtime.log",
            "content": log_content,
            "truncated": False,
            "size_bytes": len(log_content.encode("utf-8")),
        }],
    }
    assert "opaque-session-token" not in result.output


def test_stage_auth_preserves_terminal_failure_from_reload_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: _healthy_status())
    monkeypatch.setattr(
        lock_records,
        "_read_lock",
        lambda _lock_path: {"token": "transport-token"},
    )
    monkeypatch.setattr(
        probes,
        "_wait_for_runtime_readiness",
        lambda _port, _timeout: (True, None),
    )

    def fake_post(url: str, **_kwargs: object) -> httpx2.Response:
        return httpx2.Response(
            503,
            json={
                "code": "migration_failed_terminal",
                "message": "Runtime data migration failed.",
                "request_id": "request-456",
                "details": {"last_error": "table prompt_queue already exists"},
            },
            request=httpx2.Request("POST", url),
        )

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: fake_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 3
    assert json.loads(result.stderr) == {
        "ok": False,
        "error": "migration_failed_terminal",
        "message": "Runtime data migration failed.",
        "retryable": False,
        "request_id": "request-456",
        "details": {"last_error": "table prompt_queue already exists"},
    }
    assert "opaque-session-token" not in result.output


def test_stage_auth_replaces_running_daemon_without_transport_auth(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(token=None),
    )
    monkeypatch.setattr(lock_records, "_read_lock", lambda _lock_path: {})
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    def unexpected_post(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("legacy unauthenticated daemon must be stopped before HTTP reload")

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: unexpected_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["reloaded"] is False
    assert len(stopped) == 1


def test_stage_auth_replaces_running_daemon_with_incompatible_runtime_identity(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(version="older-runtime"),
    )
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    def unexpected_post(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("incompatible daemon must be stopped before HTTP reload")

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: unexpected_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["reloaded"] is False
    assert len(stopped) == 1


def test_stage_auth_replaces_same_version_daemon_with_legacy_api(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    legacy = _healthy_status()
    legacy["api_version"] = RUNTIME_API_VERSION - 1
    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: legacy)
    stopped: list[Path] = []
    monkeypatch.setattr(
        stopping,
        "_stop_existing",
        lambda lock_path: stopped.append(lock_path) is None,
    )

    def unexpected_post(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("legacy API daemon must be stopped before HTTP reload")

    monkeypatch.setattr(httpx2.Client, "post", lambda _self, *args, **kwargs: unexpected_post(*args, **kwargs))

    result = CliRunner().invoke(
        commands.app,
        ["stage-auth", "--user-id", "scoped-user", "--json"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["reloaded"] is False
    assert len(stopped) == 1


def test_remote_connect_stages_auth_then_starts_in_one_cli_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    calls: list[tuple[str, str, bool, int | None]] = []

    def fake_stage_auth_cmd(*, user_id: str, json_output: bool) -> None:
        calls.append(("auth", user_id, json_output, None))
        print(json.dumps({"ok": True, "user_id": user_id, "reloaded": True}))

    def fake_remote_up_cmd(
        *,
        user_id: str,
        json_output: bool,
        timeout_seconds: int,
    ) -> None:
        calls.append(("up", user_id, json_output, timeout_seconds))
        print(json.dumps({"ok": True, "port": 5511, "pid": 4242, "token": "transport-token"}))

    monkeypatch.setattr(remote_commands, "stage_auth_cmd", fake_stage_auth_cmd)
    monkeypatch.setattr(remote_commands, "remote_up_cmd", fake_remote_up_cmd)

    result = CliRunner().invoke(
        commands.app,
        ["remote-connect", "--user-id", "scoped-user", "--json", "--timeout", "17"],
        input="opaque-session-token",
    )

    assert result.exit_code == 0, result.output
    assert calls == [
        ("auth", "scoped-user", True, None),
        ("up", "scoped-user", True, 17),
    ]
    assert "opaque-session-token" not in result.output
    assert json.loads(result.stdout.splitlines()[-1])["port"] == 5511


def test_remote_up_reuses_only_transport_authenticated_daemon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(),
    )
    monkeypatch.setattr(
        probes,
        "_fetch_runtime_readiness",
        lambda _port: (True, None),
    )

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout) == {
        "ok": True,
        "port": 5511,
        "pid": 4242,
        "version": get_runtime_version(),
        "token": "transport-token",
        "healthy": True,
        "already_running": True,
    }


def test_remote_up_rejects_legacy_unauthenticated_daemon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(token=None),
    )

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 4
    payload = json.loads(result.stderr)
    assert payload["error"] == "transport_auth_required"


def test_remote_up_rejects_incompatible_running_runtime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setattr(
        discovery,
        "_runtime_status",
        lambda _settings: _healthy_status(version="older-runtime"),
    )

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 5
    payload = json.loads(result.stderr)
    assert payload["error"] == "runtime_identity_mismatch"
    assert payload["running_version"] == "older-runtime"
    assert payload["required_version"] == get_runtime_version()


def test_remote_up_starts_transport_authenticated_daemon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    current = {"running": False, "healthy": False}
    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: dict(current))
    monkeypatch.setattr(
        probes,
        "_fetch_runtime_readiness",
        lambda _port: (True, None),
    )
    monkeypatch.setattr(
        launching,
        "_runtime_command_args",
        lambda *, current_interpreter=False: (
            [sys.executable, "-m", "local_runtime"] if current_interpreter else ["wrong-runtime-from-path"]
        ),
    )
    captured: dict[str, object] = {}

    def fake_popen(cmd: list[str], **kwargs: object) -> object:
        captured["cmd"] = cmd
        captured["kwargs"] = kwargs
        current.update(_healthy_status(port=5512, pid=4243, token="new-transport-token"))
        return type("Child", (), {"pid": 4243, "poll": lambda self: None})()

    monkeypatch.setattr(subprocess, "Popen", fake_popen)

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 0, result.output
    assert captured["cmd"] == [
        sys.executable, "-m", "local_runtime",
        "serve",
        "--require-auth",
        "--user-id",
        "scoped-user",
    ]
    assert json.loads(result.stdout)["token"] == "new-transport-token"
    kwargs = captured["kwargs"]
    assert kwargs["stdin"] == subprocess.DEVNULL
    assert kwargs["stdout"] is kwargs["stderr"]
    assert kwargs["close_fds"] is True
    assert kwargs["start_new_session"] is (sys.platform != "win32")


def test_remote_up_reports_terminal_readiness_failure_without_claiming_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typer.testing import CliRunner

    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: _healthy_status())
    monkeypatch.setattr(
        probes,
        "_fetch_runtime_readiness",
        lambda _port: (
            False,
            {
                "ok": False,
                "error": "runtime_too_old_for_data",
                "message": "This data directory requires a newer Cairnly runtime.",
                "retryable": False,
                "request_id": "request-456",
            },
        ),
    )

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 6
    assert json.loads(result.stderr) == {
        "ok": False,
        "error": "runtime_too_old_for_data",
        "message": "This data directory requires a newer Cairnly runtime.",
        "retryable": False,
        "request_id": "request-456",
    }


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_remote_up_attaches_runtime_diagnostics_to_failure(
    monkeypatch: pytest.MonkeyPatch,
    newline: str,
) -> None:
    from typer.testing import CliRunner

    settings = RuntimeSettings(scope_user_id="scoped-user")
    settings.runtime_logs_dir.mkdir(parents=True, exist_ok=True)
    log_content = f"runtime boot traceback{newline}"
    settings.runtime_log_path.write_bytes(log_content.encode("utf-8"))
    monkeypatch.setattr(discovery, "_runtime_status", lambda _settings: _healthy_status())
    monkeypatch.setattr(
        probes,
        "_fetch_runtime_readiness",
        lambda _port: (
            False,
            {
                "ok": False,
                "error": "runtime_too_old_for_data",
                "message": "This data directory requires a newer Cairnly runtime.",
                "retryable": False,
            },
        ),
    )

    result = CliRunner().invoke(
        commands.app,
        ["remote-up", "--user-id", "scoped-user", "--json"],
    )

    assert result.exit_code == 6
    payload = json.loads(result.stderr)
    assert payload["runtime_diagnostics"] == [{
        "source": "runtime.log",
        "content": log_content,
        "truncated": False,
        "size_bytes": len(log_content.encode("utf-8")),
    }]


def test_remote_up_command_resolution_prefers_variant_command(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND_PATH", raising=False)
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND", raising=False)
    monkeypatch.setattr(sys, "argv", ["pytest"])
    monkeypatch.setitem(VARIANT, "runtimeCommand", "cairnly-local-runtime-beta")
    monkeypatch.setattr(
        shutil,
        "which",
        lambda name: f"/mock/bin/{name}" if name == "cairnly-local-runtime-beta" else None,
    )

    assert launching._runtime_command_args() == ["/mock/bin/cairnly-local-runtime-beta"]


def test_remote_up_command_resolution_falls_back_to_python_module(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND_PATH", raising=False)
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND", raising=False)
    monkeypatch.setattr(sys, "argv", ["pytest"])
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    monkeypatch.delenv("PYAPP", raising=False)

    assert launching._runtime_command_args() == [sys.executable, "-P", "-s", "-m", "local_runtime"]


def test_runtime_status_keeps_live_record_on_health_pid_mismatch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """A reused port does not prove PID reuse or authorize a second daemon."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 1111, "port": 5200, "version": "0.5.0"}),
        encoding="utf-8",
    )

    # PID 1111 is alive; reuse has not been proven
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: True)
    # But /health reports a different PID — the real server is PID 2222
    monkeypatch.setattr(
        probes,
        "_fetch_health",
        lambda port: {"ok": True, "pid": 2222, "version": "0.5.0"} if port == 5200 else None,
    )

    payload = discovery._runtime_status(settings)

    assert payload["running"] is True
    assert payload["pid"] == 1111
    assert payload["port"] == 5200
    assert payload["healthy"] is False
    assert settings.lock_path.exists() is True


def test_runtime_status_accepts_reload_worker_descended_from_lock_supervisor(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """Uvicorn reload keeps the supervisor PID in the runtime lock while the
    HTTP worker reports its own PID. A verified child must remain discoverable
    without weakening rejection of unrelated PID mismatches."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 1111, "port": 5200, "version": "0.5.0", "reload": True}),
        encoding="utf-8",
    )

    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: pid in {1111, 2222})
    monkeypatch.setattr(
        probes,
        "_fetch_health",
        lambda port: {"ok": True, "pid": 2222, "version": "0.5.0"} if port == 5200 else None,
    )
    monkeypatch.setattr(
        processes,
        "_is_descendant_process",
        lambda child_pid, ancestor_pid: (child_pid, ancestor_pid) == (2222, 1111),
    )

    payload = discovery._runtime_status(settings)

    assert payload["running"] is True
    assert payload["pid"] == 1111
    assert payload["port"] == 5200
    assert payload["healthy"] is True
    assert settings.lock_path.exists() is True


def test_serve_starts_normally_after_stale_lock_removed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """When serve detects a stale lock (dead PID), it should clean up and proceed
    to start instead of exiting with 'already running'."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 3333, "port": 5300, "version": "0.5.0"}),
        encoding="utf-8",
    )

    # PID 3333 is dead — _runtime_status will remove the lock
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    serve_called = False

    # Patch after the stale-lock status check to verify startup proceeds
    # without reaching the real server.
    def fake_bind(host: str, port: int) -> object:
        nonlocal serve_called
        serve_called = True
        raise SystemExit(0)  # Stop before actually binding/starting the server

    monkeypatch.setattr(serving, "_bind_listen_socket", fake_bind)

    with pytest.raises(SystemExit) as exc_info:
        serving.serve(settings)

    # Exit 0 from our fake port finder means we got past the lock check
    assert exc_info.value.code == 0
    assert serve_called is True
    # Lock was cleaned up
    assert settings.lock_path.exists() is False


def test_serve_exits_nonzero_for_live_unhealthy_daemon(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """When a daemon is running but unhealthy, serve should refuse to start a
    duplicate and exit non-zero."""
    settings = _make_settings(tmp_path)
    settings.lock_path.write_text(
        json.dumps({"pid": 4444, "port": 5400, "version": "0.5.0"}),
        encoding="utf-8",
    )

    # PID alive, health check fails (returns None → not healthy, but running)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: pid == 4444)
    monkeypatch.setattr(probes, "_fetch_health", lambda port: None)

    with pytest.raises(SystemExit) as exc_info:
        serving.serve(settings)

    assert exc_info.value.code == 1


def test_serve_refuses_duplicate_start_while_start_lock_is_active(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    settings = _make_settings(tmp_path)
    start_lock_path = serving._runtime_start_lock_path(settings.lock_path)
    start_lock = FileLock(str(start_lock_path), timeout=0)
    start_lock.acquire()
    monkeypatch.setattr(serving, "_START_LOCK_ACQUIRE_TIMEOUT_SECONDS", 0)

    try:
        with pytest.raises(SystemExit) as exc_info:
            serving.serve(settings)
    finally:
        start_lock.release()

    assert exc_info.value.code == 1
    assert start_lock_path.exists() is False


def test_serve_installs_graceful_sigterm_handler_that_sets_should_exit(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """Regression for the SIGTERM lock-leak: serve() must install a SIGTERM/SIGINT
    handler that flips ``should_exit``. Without it, uvicorn's ``capture_signals``
    restores ``SIG_DFL`` when serving ends, whose default action kills the
    double-forked daemon *before* ``finally: _remove_lock`` runs."""
    import local_runtime.main as runtime_main

    settings = _make_settings(tmp_path)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    class _Sock:
        def getsockname(self) -> tuple[str, int]:
            return ("127.0.0.1", 12345)

    monkeypatch.setattr(serving, "_bind_listen_socket", lambda host, port: _Sock())
    monkeypatch.setattr(runtime_main, "create_runtime_app", lambda *a, **k: object())
    monkeypatch.setattr(uvicorn, "Config", lambda *a, **k: None)

    seen: dict[str, object] = {}

    class FakeServer:
        started = True

        def __init__(self, config: object) -> None:
            self.should_exit = False

        def run(self, sockets: object = None) -> None:
            # serve() has installed the handler by now — invoke it and confirm
            # it requests a graceful stop rather than leaving SIG_DFL in place.
            handler = signal.getsignal(signal.SIGTERM)
            seen["installed"] = handler not in (signal.SIG_DFL, signal.SIG_IGN)
            if callable(handler):
                handler(signal.SIGTERM, None)
            seen["should_exit"] = self.should_exit

    monkeypatch.setattr(uvicorn, "Server", FakeServer)

    # Don't pollute the test process's signal disposition.
    saved_term = signal.getsignal(signal.SIGTERM)
    saved_int = signal.getsignal(signal.SIGINT)
    try:
        serving.serve(settings)
    finally:
        signal.signal(signal.SIGTERM, saved_term)
        signal.signal(signal.SIGINT, saved_int)

    assert seen["installed"] is True
    assert seen["should_exit"] is True


def test_serve_caps_runtime_log_while_serving(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    import local_runtime.main as runtime_main

    settings = _make_settings(tmp_path)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    class _Sock:
        def getsockname(self) -> tuple[str, int]:
            return ("127.0.0.1", 12345)

    monkeypatch.setattr(serving, "_bind_listen_socket", lambda host, port: _Sock())
    monkeypatch.setattr(runtime_main, "create_runtime_app", lambda *a, **k: object())
    monkeypatch.setattr(uvicorn, "Config", lambda *a, **k: None)

    events: list[str] = []

    class FakeRotator:
        def start(self) -> None:
            events.append("start")

        def stop(self) -> None:
            events.append("stop")

    def for_redirected_stdio(path: Path) -> FakeRotator:
        assert path == settings.runtime_log_path
        return FakeRotator()

    monkeypatch.setattr(StdioLogRotator, "for_redirected_stdio", for_redirected_stdio)

    class FakeServer:
        started = True

        def __init__(self, config: object) -> None:
            self.should_exit = False

        def run(self, sockets: object = None) -> None:
            events.append("serving")

    monkeypatch.setattr(uvicorn, "Server", FakeServer)

    saved_term = signal.getsignal(signal.SIGTERM)
    saved_int = signal.getsignal(signal.SIGINT)
    try:
        serving.serve(settings)
    finally:
        signal.signal(signal.SIGTERM, saved_term)
        signal.signal(signal.SIGINT, saved_int)

    assert events == ["start", "serving", "stop"]


@pytest.mark.parametrize("launched", [True, False], ids=["by-a-launcher", "on-its-own"])
def test_serve_begins_the_starts_log_files_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, launched: bool,
) -> None:
    """A launcher that opened runtime.log for serve already began the start's
    files; beginning them again would move the file serve writes into aside."""
    import local_runtime.main as runtime_main
    from local_runtime.runtime.log_files import LOGS_PREPARED_ENV

    settings = _make_settings(tmp_path)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    class _Sock:
        def getsockname(self) -> tuple[str, int]:
            return ("127.0.0.1", 12345)

    monkeypatch.setattr(serving, "_bind_listen_socket", lambda host, port: _Sock())
    monkeypatch.setattr(runtime_main, "create_runtime_app", lambda *a, **k: object())
    monkeypatch.setattr(uvicorn, "Config", lambda *a, **k: None)
    monkeypatch.setattr(StdioLogRotator, "for_redirected_stdio", lambda path: None)
    prepared: list[Path] = []
    monkeypatch.setattr(runtime_logs, "_prepare_runtime_log_files", lambda s: prepared.append(s.runtime_log_path))
    if launched:
        monkeypatch.setenv(LOGS_PREPARED_ENV, "1")
    else:
        monkeypatch.delenv(LOGS_PREPARED_ENV, raising=False)

    class FakeServer:
        started = True

        def __init__(self, config: object) -> None:
            self.should_exit = False

        def run(self, sockets: object = None) -> None:
            pass

    monkeypatch.setattr(uvicorn, "Server", FakeServer)

    saved_term = signal.getsignal(signal.SIGTERM)
    saved_int = signal.getsignal(signal.SIGINT)
    try:
        serving.serve(settings)
    finally:
        signal.signal(signal.SIGTERM, saved_term)
        signal.signal(signal.SIGINT, saved_int)

    assert prepared == ([] if launched else [settings.runtime_log_path])
    # Nothing serve starts inherits the flag.
    assert LOGS_PREPARED_ENV not in os.environ


def test_launcher_begins_the_starts_log_files_and_tells_serve(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    from local_runtime.runtime.log_files import LOGS_PREPARED_ENV

    settings = _make_settings(tmp_path)
    prepared: list[Path] = []
    monkeypatch.setattr(runtime_logs, "_prepare_runtime_log_files", lambda s: prepared.append(s.runtime_log_path))
    seen_env: dict[str, str] = {}

    class FakePopen:
        pid = 4321

        def __init__(self, command: list[str], **kwargs: object) -> None:
            seen_env.update(kwargs["env"])

    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    monkeypatch.setattr(lock_records, "_write_lock", lambda *a, **k: None)
    settings.runtime_log_path.parent.mkdir(parents=True, exist_ok=True)

    launching._launch_runtime(settings, reload=False)

    assert prepared == [settings.runtime_log_path]
    assert seen_env[LOGS_PREPARED_ENV] == "1"


def test_serve_wires_stale_runtime_handover_to_the_migration_boundary(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import local_runtime.main as runtime_main

    settings = _make_settings(tmp_path)
    monkeypatch.setattr(processes, "_is_process_alive", lambda pid: False)

    class _Sock:
        def getsockname(self) -> tuple[str, int]:
            return ("127.0.0.1", 12345)

    monkeypatch.setattr(serving, "_bind_listen_socket", lambda host, port: _Sock())
    captured: dict[str, object] = {}

    def fake_create_runtime_app(
        runtime_settings: RuntimeSettings,
        *,
        auth_token: str | None,
        runtime_port: int | None,
        before_migration: object,
    ) -> object:
        captured["settings"] = runtime_settings
        captured["before_migration"] = before_migration
        assert runtime_port == 12345
        return object()

    monkeypatch.setattr(runtime_main, "create_runtime_app", fake_create_runtime_app)
    monkeypatch.setattr(uvicorn, "Config", lambda *a, **k: None)
    prepared: list[RuntimeSettings] = []
    monkeypatch.setattr(
        stopping,
        "_prepare_database_migration",
        lambda runtime_settings: prepared.append(runtime_settings),
    )

    class FakeServer:
        started = True

        def __init__(self, config: object) -> None:
            self.should_exit = False

        def run(self, sockets: object = None) -> None:
            callback = captured["before_migration"]
            assert callable(callback)
            callback()

    monkeypatch.setattr(uvicorn, "Server", FakeServer)

    saved_term = signal.getsignal(signal.SIGTERM)
    saved_int = signal.getsignal(signal.SIGINT)
    try:
        serving.serve(settings)
    finally:
        signal.signal(signal.SIGTERM, saved_term)
        signal.signal(signal.SIGINT, saved_int)

    assert captured["settings"] is settings
    assert prepared == [settings]


def test_spawn_detached_windows_popens_clean_child_and_prints_lock_json(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Windows launcher: spawn a foreground child (NO `--print-port-and-detach`),
    wait for the lock, then print the `{port,pid,token,version}` JSON read back
    from the lock (the child generates its own token — nothing crosses the
    process boundary)."""
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    settings = _make_settings(tmp_path, scope_user_id="scoped-user")

    captured: dict[str, object] = {}

    class FakePopen:
        def __init__(self, cmd: list[str], **kwargs: object) -> None:
            captured["cmd"] = cmd
            captured["kwargs"] = kwargs
            self.pid = 4321
            # Simulate the child publishing the lock right after spawn.
            settings.lock_path.write_text(
                json.dumps({"pid": 4321, "port": 5599, "version": "9.9.9", "token": "tok-abc"}),
                encoding="utf-8",
            )

    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    monkeypatch.setattr(launching, "_runtime_command_args", lambda: ["cairnly-local-runtime"])

    serving._spawn_detached_windows(settings, port=None, require_auth=True)

    payload = json.loads(capsys.readouterr().out.strip())
    assert payload == {"port": 5599, "pid": 4321, "version": "9.9.9", "token": "tok-abc"}

    cmd = captured["cmd"]
    assert cmd[:2] == ["cairnly-local-runtime", "serve"]
    assert "--print-port-and-detach" not in cmd  # the child is a plain foreground serve
    assert "--port" not in cmd  # none given → child binds an OS-assigned port
    assert "--require-auth" in cmd
    assert cmd[cmd.index("--user-id") + 1] == "scoped-user"
    kwargs = captured["kwargs"]
    assert kwargs["stdin"] is subprocess.DEVNULL
    assert kwargs["close_fds"] is True
    assert "creationflags" in kwargs  # CREATE_NO_WINDOW on Windows, 0 elsewhere


def test_spawn_detached_windows_errors_when_child_never_writes_lock(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """If the child never publishes a lock within the wait budget, the launcher
    fails loudly (exit 1) instead of printing a half-empty JSON line."""
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    settings = _make_settings(tmp_path)

    class FakePopen:
        def __init__(self, cmd: list[str], **kwargs: object) -> None:
            self.pid = 9999  # never writes a lock

    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    monkeypatch.setattr(launching, "_runtime_command_args", lambda: ["cairnly-local-runtime"])
    # Don't actually poll for 30s — return immediately with no lock present.
    monkeypatch.setattr(serving, "_wait_for_runtime_lock", lambda lock_path, timeout=5.0: None)

    with pytest.raises(SystemExit) as exc_info:
        serving._spawn_detached_windows(settings)

    assert exc_info.value.code == 1
    assert "did not start" in capsys.readouterr().err


def test_serve_dispatches_to_windows_launcher_on_win32(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """On Windows, `serve(--print-port-and-detach)` hands off to the win32 launcher
    and never reaches the POSIX start-lock / double-fork path."""
    settings = _make_settings(tmp_path)
    monkeypatch.setattr(sys, "platform", "win32")

    called: dict[str, object] = {}

    def fake_launcher(s: object, *, port: int | None = None, require_auth: bool = False) -> None:
        called.update(settings=s, port=port, require_auth=require_auth)

    monkeypatch.setattr(serving, "_spawn_detached_windows", fake_launcher)

    def _must_not_run(_s: object) -> object:
        raise AssertionError("win32 launcher must return before acquiring the start lock")

    monkeypatch.setattr(serving, "_acquire_runtime_start_lock", _must_not_run)

    serving.serve(settings, port=7000, print_port_and_detach=True, require_auth=True)

    assert called == {"settings": settings, "port": 7000, "require_auth": True}


def test_force_utf8_stdio_prevents_cp1252_log_crash(monkeypatch: pytest.MonkeyPatch) -> None:
    # Reproduce the Windows daemon log stream: stdout is a binary buffer wrapped
    # as text with the locale codepage (cp1252). A log line with non-Latin-1
    # content (LLM output / error payloads) raises UnicodeEncodeError on write.
    cp1252_stdout = io.TextIOWrapper(io.BytesIO(), encoding="cp1252", newline="")
    message = "TaskGroup error “smart quotes” 你好 \U0001f525"

    monkeypatch.setattr("sys.stdout", cp1252_stdout)
    with pytest.raises(UnicodeEncodeError):
        print(message)

    # After the fix the same stream encodes as UTF-8 and the write succeeds.
    cp1252_stdout = io.TextIOWrapper(io.BytesIO(), encoding="cp1252", newline="")
    monkeypatch.setattr("sys.stdout", cp1252_stdout)
    commands._force_utf8_stdio()
    assert cp1252_stdout.encoding == "utf-8"
    print(message)  # must not raise


def test_distribution_commands_are_not_registered() -> None:
    from typer.testing import CliRunner

    runner = CliRunner()
    for command in ("install", "update", "uninstall", "repair", "doctor", "migrate-db"):
        result = runner.invoke(commands.app, [command, "runtime"])
        assert result.exit_code != 0
        assert "No such command" in result.output
