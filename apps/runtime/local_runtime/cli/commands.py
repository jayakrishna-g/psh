"""Runtime daemon CLI — the Typer app and the lifecycle commands."""

from __future__ import annotations

import asyncio
import json
import math
import os
import sys
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Annotated, Any

import httpx2
import typer
from filelock import FileLock, Timeout

from local_runtime.cli import daemon_ops, discovery, lifecycle, serving, stopping
from local_runtime.network.http import make_local_sync_http_client
from local_runtime.settings import RuntimeSettings
from local_runtime.version import get_runtime_version

app = typer.Typer(
    name="cairnly-local-runtime",
    help="Cairnly Local Runtime Daemon",
    no_args_is_help=True,
    add_completion=False,
)


def _version_callback(value: bool) -> None:
    if value:
        print(get_runtime_version())
        raise typer.Exit()


@app.callback()
def _global_options(
    version: Annotated[
        bool,
        typer.Option("--version", callback=_version_callback, is_eager=True, help="Print version and exit."),
    ] = False,
) -> None:
    """Cairnly Local Runtime Daemon."""


@app.command(name="ensure")
def ensure_cmd(
    user_id: Annotated[str | None, typer.Option("--user-id")] = None,
    restart: Annotated[bool, typer.Option("--restart", help="Explicitly stop and replace this instance.")] = False,
    reload: Annotated[bool, typer.Option("--reload")] = False,
    timeout_seconds: Annotated[float, typer.Option("--timeout", min=0.1)] = 480,
    allow_pending: Annotated[bool, typer.Option("--allow-pending", help="Return a pending launch for continued observation.")] = False,
    expected_version: Annotated[str | None, typer.Option("--expected-version")] = None,
    expected_variant: Annotated[str | None, typer.Option("--expected-variant")] = None,
    json_output: Annotated[bool, typer.Option("--json", help="Emit the endpoint or structured failure as JSON.")] = False,
) -> None:
    """Ensure one compatible daemon is ready and return its endpoint."""
    settings = RuntimeSettings(scope_user_id=user_id)
    daemon_ops._emit_daemon_result(lambda: lifecycle._ensure_runtime(
        settings, restart=restart, reload=reload, timeout_seconds=timeout_seconds,
        expected_version=expected_version, expected_variant=expected_variant, allow_pending=allow_pending,
    ))


@app.command(name="serve")
def serve_cmd(
    port: Annotated[int | None, typer.Option("--port", help="Port to bind (default: random).")] = None,
    user_id: Annotated[str | None, typer.Option("--user-id", help="Scope data directory to this user ID.")] = None,
    print_port_and_detach: Annotated[
        bool,
        typer.Option(
            "--print-port-and-detach",
            help=(
                "Bind, print one JSON line {port, pid, version, token?} to stdout, "
                "then daemonize. Used by SSH bootstrap."
            ),
        ),
    ] = False,
    require_auth: Annotated[
        bool,
        typer.Option(
            "--require-auth",
            help="Generate a bearer token at startup and require it on every request.",
        ),
    ] = False,
    reload: Annotated[
        bool,
        typer.Option(
            "--reload",
            help="Hot-reload on source change (dev variant only; incompatible with --print-port-and-detach).",
        ),
    ] = False,
) -> None:
    """Start the runtime daemon."""
    settings = RuntimeSettings(scope_user_id=user_id)
    if reload and not settings.dev_mode:
        typer.echo("error: --reload requires the dev variant", err=True)
        raise typer.Exit(code=2)
    if reload and print_port_and_detach:
        typer.echo(
            "error: --reload is incompatible with --print-port-and-detach",
            err=True,
        )
        raise typer.Exit(code=2)
    serving.serve(
        settings,
        port=port,
        print_port_and_detach=print_port_and_detach,
        require_auth=require_auth,
        reload=reload,
    )


@app.command()
def restart(
    user_id: Annotated[str | None, typer.Option("--user-id", help="Scope data directory to this user ID.")] = None,
    reload: Annotated[bool, typer.Option("--reload", help="Hot-reload on source change (dev variant only).")] = False,
    timeout_seconds: Annotated[float, typer.Option("--timeout", min=0.1)] = 480,
    json_output: Annotated[bool, typer.Option("--json", help="Emit a structured result.")] = False,
) -> None:
    """Stop this instance and ensure a fresh ready daemon (alias for ensure --restart)."""
    settings = RuntimeSettings(scope_user_id=user_id)
    daemon_ops._emit_daemon_result(lambda: lifecycle._ensure_runtime(
        settings, restart=True, reload=reload, timeout_seconds=timeout_seconds,
    ))


def _observe_runtime_startup(
    settings: RuntimeSettings, *, http_client: httpx2.Client | None = None,
    observing_since: float | None = None,
) -> dict[str, Any]:
    """Read-only continuation: no launch, stop, upgrade, or token adoption."""
    try:
        with daemon_ops._daemon_operation_lock(settings, 0):
            current = discovery._runtime_status(settings, include_readiness=True, http_client=http_client)
            try:
                daemon_ops._assert_configured_owner(current)
                if not current.get("running"):
                    raise daemon_ops.DaemonCommandError("runtime_start_failed", "Cairnly stopped before it finished starting. Please try again.", retryable=True)
                failure = current.get("ready_error")
                if isinstance(failure, dict) and failure.get("retryable") is not True:
                    return {**current, **failure}
                return {**current, "ok": True, "pending": current.get("ready") is not True}
            except daemon_ops.DaemonCommandError as exc:
                return {**current, **exc.payload}
    except Timeout:
        from local_runtime.runtime.startup import STARTUP_EXPECTATIONS

        elapsed = max(0, time.monotonic() - (observing_since or time.monotonic()))
        expected = STARTUP_EXPECTATIONS["waiting_for_operation"]
        return {"ok": True, "running": False, "healthy": False, "ready": False, "pending": True,
                "startup": {"phase": "waiting_for_operation", "elapsed_seconds": round(elapsed, 1),
                            "expected_seconds": expected, "delayed": elapsed >= expected}}


@app.command()
def status(
    user_id: Annotated[str | None, typer.Option("--user-id", help="Scope data directory to this user ID.")] = None,
    json_output: Annotated[bool, typer.Option("--json", help="Emit machine-readable JSON.")] = False,
    startup: Annotated[bool, typer.Option("--startup", help="Observe a pending startup without launching or replacing it.")] = False,
    watch: Annotated[bool, typer.Option(
        "--watch", help="Keep stdin open; each empty input line requests one fresh JSON status. EOF exits.",
    )] = False,
) -> None:
    """Show scoped daemon status."""
    settings = RuntimeSettings(scope_user_id=user_id)
    observing_since = time.monotonic()

    def emit_status(client: httpx2.Client | None = None) -> None:
        if startup:
            payload = _observe_runtime_startup(settings, http_client=client, observing_since=observing_since)
            print(json.dumps(payload), flush=True)
            return
        payload = (
            discovery._runtime_status(settings, include_readiness=True, http_client=client)
            if client else discovery._runtime_status(settings, include_readiness=True)
        )
        payload.setdefault("ready", False)
        try:
            daemon_ops._assert_configured_owner(payload)
        except daemon_ops.DaemonCommandError as exc:
            payload.update(ready=False, ready_error=exc.payload)
        print(json.dumps(payload, indent=None if json_output or watch else 2), flush=True)

    if not watch:
        emit_status()
        return

    # Client-driven requests avoid both repeated interpreter startup and a
    # second polling clock/cache. Pipe EOF also retires the monitor when its
    # parent exits, on Windows as well as POSIX. It never owns the daemon.
    try:
        # Reuse transport/TLS setup as well as the interpreter. Bounds remain
        # per probe, and an endpoint change is discovered afresh on each request.
        with make_local_sync_http_client(timeout=5, limits=httpx2.Limits(max_connections=2, max_keepalive_connections=2)) as client:
            while request := sys.stdin.readline(2):
                if request not in ("\n", "\r\n"):
                    typer.echo("Status monitor expects an empty input line.", err=True)
                    raise typer.Exit(code=2)
                emit_status(client)
    except BrokenPipeError:
        # The client closed its read end while a health probe was in flight.
        sys.stdout = open(os.devnull, "w")


@app.command()
def stop(
    user_id: Annotated[str | None, typer.Option("--user-id", help="Scope data directory to this user ID.")] = None,
    json_output: Annotated[bool, typer.Option("--json", help="Emit a structured result.")] = False,
    force: Annotated[bool, typer.Option("--force", help="Kill only the explicitly confirmed scoped Runtime, without waiting for graceful shutdown.")] = False,
    expected_pid: Annotated[int | None, typer.Option("--expected-pid", help="PID captured by the failed stop operation.")] = None,
    expected_started_at: Annotated[float | None, typer.Option("--expected-started-at", help="Process birth time captured by the failed stop operation.")] = None,
) -> None:
    """Stop the running daemon."""
    settings = RuntimeSettings(scope_user_id=user_id)
    def stop_owned() -> dict[str, Any]:
        if force and (not user_id or not user_id.strip() or expected_pid is None or expected_pid <= 0
                      or expected_started_at is None or not math.isfinite(expected_started_at) or expected_started_at <= 0):
            raise daemon_ops.DaemonCommandError(
                "runtime_force_stop_confirmation_required", "Force stop requires a user scope and the exact process identity from the failed stop.",
            )
        guard = daemon_ops._daemon_operation_lock(settings, timeout=10) if force else daemon_ops._daemon_operation_lock(settings)
        with guard:
            daemon_ops._assert_configured_owner(discovery._runtime_status(settings))
            stopped = stopping._stop_configured_runtime(settings, force=True, expected_process={
                "pid": expected_pid, "process_started_at": expected_started_at,
            }) if force else stopping._stop_configured_runtime(settings)
            if not stopped:
                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Could not stop the configured Runtime safely.")
            return {"ok": True}

    if json_output:
        daemon_ops._emit_daemon_result(stop_owned)
    else:
        try:
            stop_owned()
        except (daemon_ops.DaemonCommandError, OSError, Timeout) as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1) from None


@app.command(name="rebuild-database")
def rebuild_database_cmd(
    request_path: Annotated[
        Path,
        typer.Option(
            "--request",
            help="Path to the Desktop-generated rebuild request JSON.",
        ),
    ],
    user_id: Annotated[
        str | None,
        typer.Option("--user-id", help="Scope the runtime data directory to this user ID."),
    ] = None,
    confirm_data_loss: Annotated[
        bool,
        typer.Option(
            "--confirm-data-loss",
            help="Confirm loss of SQLite-only state after preserving the old database.",
        ),
    ] = False,
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Emit machine-readable JSON."),
    ] = False,
) -> None:
    """Preserve the current DB, rebuild it, and recover validated chat files."""
    def emit(payload: dict[str, Any], *, ok: bool = True) -> None:
        rendered = json.dumps(payload) if json_output else json.dumps(payload, indent=2)
        print(rendered, file=sys.stdout if ok else sys.stderr)

    if not confirm_data_loss:
        emit(
            {
                "ok": False,
                "error": "confirmation_required",
                "message": "Database rebuild requires explicit user confirmation.",
            },
            ok=False,
        )
        raise typer.Exit(code=2)

    from local_runtime.persistence.sql.rebuild import (
        DatabaseFilesInUseError,
        DatabaseRebuildRequest,
        rebuild_database_from_chat_files,
    )
    try:
        request = DatabaseRebuildRequest.model_validate_json(
            request_path.read_text(encoding="utf-8")
        )
    except Exception as exc:
        emit(
            {
                "ok": False,
                "error": "invalid_rebuild_request",
                "message": str(exc),
            },
            ok=False,
        )
        raise typer.Exit(code=2) from exc

    settings = RuntimeSettings(scope_user_id=user_id)
    failed_locks = stopping._stop_database_runtime_instances(settings)
    if failed_locks:
        emit(
            {
                "ok": False,
                "error": "runtime_still_running",
                "message": (
                    "One or more Cairnly runtime processes still own this database. "
                    "Close every Cairnly window and retry."
                ),
                "lock_paths": [str(path) for path in failed_locks],
            },
            ok=False,
        )
        raise typer.Exit(code=1)

    lock_path = settings.db_path.parent / ".migration.lock"
    try:
        with FileLock(str(lock_path), timeout=30):
            result = asyncio.run(
                rebuild_database_from_chat_files(
                    data_root=settings.resolved_data_dir,
                    db_path=settings.db_path,
                    owner_user_id=request.owner_user_id,
                    workspaces=request.workspaces,
                    confirmed=True,
                )
            )
    except DatabaseFilesInUseError as exc:
        emit(
            {
                "ok": False,
                "error": "database_files_in_use",
                "message": str(exc),
            },
            ok=False,
        )
        raise typer.Exit(code=1) from exc
    except Exception as exc:
        emit(
            {
                "ok": False,
                "error": "database_rebuild_failed",
                "message": str(exc),
            },
            ok=False,
        )
        raise typer.Exit(code=1) from exc

    emit({"ok": True, **result.model_dump(mode="json")})


def _force_utf8_stdio() -> None:
    """Make stdout/stderr UTF-8 so a log write can never crash the daemon.

    The detached daemon's stdout/stderr are redirected to ``runtime.log`` (a
    binary file handle owned by the launcher), so the child interpreter encodes
    log text with the OS locale codepage — cp1252 on most Windows installs. Any
    log line carrying a non-Latin-1 character (LLM output, smart quotes, CJK,
    emoji) then raises ``UnicodeEncodeError`` from ``print()``. That is doubly
    damaging because it fires inside the unhandled-exception handler *while it
    logs another error*, so the encoding failure takes down the prompt/request
    task instead of producing a log line. UTF-8 with ``errors="replace"`` makes
    a stray character degrade to ``?`` rather than abort the write.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            # Stream can't be reconfigured (already detached/replaced). Best
            # effort — never let stdio setup abort startup.
            pass


def main(argv: Sequence[str] | None = None) -> None:
    """Entry point for the Typer runtime CLI."""
    from local_runtime.logging import configure_runtime_logging

    _force_utf8_stdio()
    configure_runtime_logging()
    if argv is not None:
        app(list(argv), standalone_mode=False)
    else:
        app()
