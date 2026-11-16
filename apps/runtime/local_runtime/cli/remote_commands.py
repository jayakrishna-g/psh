"""Remote bootstrap commands: ``stage-auth``, ``remote-up`` and ``remote-connect``."""

from __future__ import annotations

import asyncio
import json
import sys
import time
from contextlib import redirect_stdout
from typing import Annotated, Any

import typer

from local_runtime.cli import (
    daemon_ops,
    discovery,
    lifecycle,
    lock_records,
    probes,
    runtime_logs,
    stopping,
    upgrades,
)
from local_runtime.cli.commands import app
from local_runtime.network.http import make_local_sync_http_client
from local_runtime.settings import RuntimeSettings

MAX_STAGED_SESSION_TOKEN_BYTES = 64 * 1024


@app.command(name="stage-auth")
def stage_auth_cmd(
    user_id: Annotated[
        str,
        typer.Option("--user-id", help="User-scoped data directory that will receive the session."),
    ],
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Emit machine-readable JSON."),
    ] = False,
) -> None:
    """Read an opaque session from stdin and persist it for a scoped runtime."""
    settings: RuntimeSettings | None = None

    def emit(payload: dict[str, Any], *, ok: bool = True) -> None:
        if not ok and settings is not None:
            diagnostics = runtime_logs._runtime_failure_diagnostics(settings)
            if diagnostics:
                payload = {**payload, "runtime_diagnostics": diagnostics}
        rendered = json.dumps(payload) if json_output else json.dumps(payload, indent=2)
        print(rendered, file=sys.stdout if ok else sys.stderr)

    resolved_user_id = user_id.strip()
    raw_token = sys.stdin.buffer.read(MAX_STAGED_SESSION_TOKEN_BYTES + 1)
    if not resolved_user_id:
        emit({"ok": False, "error": "user_id_required"}, ok=False)
        raise typer.Exit(code=2)
    if not raw_token or not raw_token.strip():
        emit({"ok": False, "error": "session_token_required"}, ok=False)
        raise typer.Exit(code=2)
    if len(raw_token) > MAX_STAGED_SESSION_TOKEN_BYTES:
        emit({"ok": False, "error": "session_token_too_large"}, ok=False)
        raise typer.Exit(code=2)

    try:
        session_token = raw_token.decode("utf-8").strip()
    except UnicodeDecodeError:
        emit({"ok": False, "error": "session_token_must_be_utf8"}, ok=False)
        raise typer.Exit(code=2) from None

    settings = RuntimeSettings(scope_user_id=resolved_user_id)
    try:
        from local_runtime.auth.facade import stage_scoped_auth_payload

        current = discovery._runtime_status(settings)
        if not current.get("storage_owner_id") or not current.get("healthy") or not current.get("token"):
            # SSH stages auth before remote-up. Pre-lease owners do not block
            # lease acquisition, even with a live launch record. Verify and
            # retire them before staging, as well as shipped descriptor owners
            # whose missing record lost their transport credentials.
            deadline = time.monotonic() + 30
            with daemon_ops._daemon_operation_lock(settings, 30), redirect_stdout(sys.stderr):
                upgrades._prepare_runtime_upgrade(settings, deadline=deadline)
        asyncio.run(
            stage_scoped_auth_payload(
                resolved_user_id,
                {
                    "session_token": session_token,
                    "access_token": session_token,
                    "provider": "supabase",
                },
            )
        )

        status_payload = discovery._runtime_status(settings)
        # Lease-aware staging already updated the live owner's credential and cache.
        reloaded = bool(status_payload.get("storage_owner_id") and status_payload.get("healthy"))
        if not reloaded and status_payload.get("running") and status_payload.get("healthy"):
            if not discovery._running_runtime_matches_cli(status_payload):
                if not stopping._stop_existing(settings.lock_path):
                    raise RuntimeError(
                        "Auth was staged, but the incompatible runtime daemon "
                        "could not be stopped"
                    )
            else:
                port = status_payload.get("port")
                if not isinstance(port, int):
                    raise RuntimeError("Running runtime did not report a valid port")
                lock_payload = lock_records._read_lock(settings.lock_path)
                transport_token = lock_payload.get("token") if lock_payload else None
                if not isinstance(transport_token, str) or not transport_token:
                    # SSH runtimes must never expose session-bearing APIs to other
                    # users of the remote machine through an unauthenticated
                    # loopback port. Stop an older daemon so remote-up can replace
                    # it with a transport-authenticated process.
                    if not stopping._stop_existing(settings.lock_path):
                        raise RuntimeError(
                            "Auth was staged, but the unauthenticated runtime daemon "
                            "could not be stopped"
                        )
                else:
                    ready, readiness_failure = probes._wait_for_runtime_readiness(port, 5)
                    if (
                        not ready
                        and readiness_failure
                        and readiness_failure.get("error") == "runtime_readiness_unsupported"
                    ):
                        # A same-version dev rebuild can replace the PyApp install
                        # while an older daemon remains in memory without readiness
                        # or auth-reload support. The next remote-up starts the
                        # staged runtime.
                        if not stopping._stop_existing(settings.lock_path):
                            raise RuntimeError(
                                "Auth was staged, but the incompatible runtime daemon "
                                "could not be stopped"
                            )
                    elif not ready:
                        emit(
                            readiness_failure
                            or {
                                "ok": False,
                                "error": "runtime_readiness_failed",
                                "message": "The runtime did not become ready.",
                                "retryable": True,
                            },
                            ok=False,
                        )
                        raise typer.Exit(code=3)
                    else:
                        with make_local_sync_http_client(timeout=5) as client:
                            response = client.post(
                                f"http://127.0.0.1:{port}/api/auth/reload-session",
                                headers={"Authorization": f"Bearer {transport_token}"},
                            )
                        if response.status_code == 404:
                            if not stopping._stop_existing(settings.lock_path):
                                raise RuntimeError(
                                    "Auth was staged, but the incompatible runtime daemon "
                                    "could not be stopped"
                                )
                        elif response.status_code >= 400:
                            emit(
                                probes._runtime_failure_from_response(
                                    response,
                                    fallback_code="auth_reload_failed",
                                    fallback_message=(
                                        "The running runtime could not reload the staged session."
                                    ),
                                ),
                                ok=False,
                            )
                            raise typer.Exit(code=3)
                        else:
                            reloaded = True
    except typer.Exit:
        raise
    except daemon_ops.DaemonCommandError as exc:
        emit(exc.payload, ok=False)
        raise typer.Exit(code=3) from None
    except Exception as exc:
        emit(
            {
                "ok": False,
                "error": "auth_stage_failed",
                "message": str(exc),
            },
            ok=False,
        )
        raise typer.Exit(code=3) from None

    emit({"ok": True, "user_id": resolved_user_id, "reloaded": reloaded})


@app.command(name="remote-up")
def remote_up_cmd(
    user_id: Annotated[
        str | None,
        typer.Option("--user-id", help="Scope data directory to this user ID."),
    ] = None,
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Emit machine-readable JSON."),
    ] = False,
    timeout_seconds: Annotated[
        int,
        typer.Option("--timeout", min=1, help="Max seconds to wait for the daemon to become ready."),
    ] = 30,
) -> None:
    """Use the shared lifecycle controller, preserving the SSH wire protocol."""
    settings = RuntimeSettings(scope_user_id=user_id)
    try:
        with redirect_stdout(sys.stderr):
            result = lifecycle._ensure_runtime(settings, timeout_seconds=timeout_seconds)
    except Exception as exc:
        if isinstance(exc, daemon_ops.DaemonCommandError):
            payload = exc.payload
        else:
            payload = {
                "ok": False, "error": "runtime_control_failed",
                "message": "The SSH runtime lifecycle operation failed; retry the connection.",
                "details": {"exception_type": type(exc).__name__},
            }
        diagnostics = runtime_logs._runtime_failure_diagnostics(settings)
        if diagnostics:
            payload = {**payload, "runtime_diagnostics": diagnostics}
        print(json.dumps(payload, indent=None if json_output else 2), file=sys.stderr)
        # Exit codes and output streams are protocol compatibility, not policy.
        code = {"transport_auth_required": 4, "runtime_identity_mismatch": 5}.get(
            payload.get("error"), 6 if "retryable" in payload else 3,
        )
        raise typer.Exit(code=code) from None
    payload = {key: result[key] for key in (
        "ok", "port", "pid", "version", "token", "healthy", "already_running",
    )}
    print(json.dumps(payload, indent=None if json_output else 2))


@app.command(name="remote-connect")
def remote_connect_cmd(
    user_id: Annotated[
        str,
        typer.Option("--user-id", help="User-scoped data directory that will receive the session."),
    ],
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Emit machine-readable JSON."),
    ] = False,
    timeout_seconds: Annotated[
        int,
        typer.Option("--timeout", help="Max seconds to wait for the daemon to become ready."),
    ] = 30,
) -> None:
    """Stage auth and ensure the scoped SSH runtime in one launcher process.

    The two underlying operations retain their existing validation, diagnostics,
    and non-destructive handling of an unhealthy daemon. Machine readers should
    consume the final JSON line, which is the remote-up result.
    """
    stage_auth_cmd(user_id=user_id, json_output=json_output)
    remote_up_cmd(
        user_id=user_id,
        json_output=json_output,
        timeout_seconds=timeout_seconds,
    )
