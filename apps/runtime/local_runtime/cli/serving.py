"""The ``serve`` daemon body, its start lock, and the Windows detached spawn.

The double-fork block in ``serve()`` is hostile to refactoring.
Do not edit the fork/setsid/dup2 sequence unless you know what you're doing.
"""

from __future__ import annotations

import json
import os
import secrets
import signal
import socket as _socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import structlog
import typer
from filelock import FileLock, Timeout

from local_runtime.cli import discovery, launching, lock_records, runtime_logs, stopping
from local_runtime.runtime.log_files import LOGS_PREPARED_ENV, StdioLogRotator
from local_runtime.settings import RuntimeSettings
from local_runtime.version import get_runtime_version

# Keep the pre-split logger name.
logger = structlog.get_logger("local_runtime.cli")


def _bind_listen_socket(host: str, port: int) -> _socket.socket:
    """Bind a TCP socket and return it *live* (the caller serves on it).

    Binding once and handing the same socket to uvicorn via
    ``server.run(sockets=[sock])`` removes the probe-then-rebind race of the
    old ``bind(0) -> getsockname -> close -> let uvicorn rebind`` dance: the
    socket is never closed between bind and serve, and nothing crosses a
    process boundary. Pass ``port=0`` to let the OS assign a free port.

    ``SO_REUSEADDR`` is set only off-Windows — on Windows it permits port
    hijacking and we don't need it (an ephemeral bind is already unique).
    Mirrors uvicorn's ``Config.bind_socket`` (bind, no ``listen()`` — uvicorn's
    startup hands the socket to asyncio, which listens).
    """
    sock = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    if sys.platform != "win32":
        sock.setsockopt(_socket.SOL_SOCKET, _socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    return sock


_START_LOCK_ACQUIRE_TIMEOUT_SECONDS = 10.0
_START_LOCK_PARENT_WAIT_SECONDS = 5.0


def _runtime_start_lock_path(lock_path: Path) -> Path:
    return lock_path.with_name(f"{lock_path.name}.starting.lock")


def _wait_for_runtime_lock(lock_path: Path, timeout: float = _START_LOCK_PARENT_WAIT_SECONDS) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if lock_records._read_lock(lock_path) is not None:
            return
        time.sleep(0.05)


def _acquire_runtime_start_lock(settings: RuntimeSettings) -> FileLock:
    start_lock_path = _runtime_start_lock_path(settings.lock_path)
    start_lock_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        lock = FileLock(str(start_lock_path), timeout=_START_LOCK_ACQUIRE_TIMEOUT_SECONDS)
        lock.acquire()
    except Timeout:
        status = discovery._runtime_status(settings)
        if status.get("running"):
            if status.get("healthy"):
                raise TimeoutError(
                    f"runtime daemon became healthy on port {status.get('port')} while waiting for start lock"
                ) from None
            raise TimeoutError(
                f"runtime daemon is starting but unhealthy on port {status.get('port')}"
            ) from None
        raise TimeoutError(f"another runtime start is already in progress: {start_lock_path}") from None
    except OSError as exc:
        raise TimeoutError(f"could not acquire runtime start lock {start_lock_path}: {exc}") from exc
    return lock


def _spawn_detached_windows(
    settings: RuntimeSettings,
    *,
    port: int | None = None,
    require_auth: bool = False,
) -> None:
    """Windows detach: spawn a windowless foreground child that serves.

    Windows has no ``os.fork()`` for the POSIX double-fork, so the launcher
    starts the child via ``subprocess.Popen`` with ``CREATE_NO_WINDOW`` (no
    console, no flash, outlives the launcher), waits for the child to publish
    the lock, then prints the ``{port, pid, version, token?}`` JSON line callers
    expect and returns. The child runs the normal foreground ``serve`` path — it
    binds its own socket, generates the token, and writes the lock — so nothing
    crosses the process boundary.

    Mirrors mypy/dmypy's win32 ``daemonize`` pattern (Popen + creationflags +
    hidden window) without its pickle-into-argv / status-file machinery, which
    our lock file + TCP token already replace.
    """
    settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    log_path = settings.runtime_log_path
    runtime_logs._prepare_runtime_log_files(settings)

    child_cmd = [*launching._runtime_command_args(), "serve"]
    if port is not None:
        child_cmd += ["--port", str(port)]
    if require_auth:
        child_cmd.append("--require-auth")
    if settings.scope_user_id:
        child_cmd += ["--user-id", str(settings.scope_user_id)]

    # CREATE_NO_WINDOW: no console window (avoids the flash DETACHED_PROCESS can
    # cause — cf. mypy dmypy_server.py:52); the child is independent and outlives
    # this launcher. Deliberately NOT CREATE_NEW_PROCESS_GROUP — we stop via the
    # HTTP shutdown endpoint, not console signals. getattr keeps this importable
    # off Windows for unit tests.
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    # Force the child interpreter into UTF-8 mode so its log stream (redirected
    # to the binary runtime.log below) encodes as UTF-8 from the first byte,
    # not the Windows locale codepage (cp1252). Without this, any log line with
    # a non-Latin-1 char raises UnicodeEncodeError — and when it fires inside the
    # error handler it takes down the prompt task. ``main()`` also reconfigures
    # stdio defensively, but the env var covers logging before main() runs and
    # the child's default open() encoding too.
    child_env = launching._runtime_child_env(settings)
    # This launcher began the start's log files; the serve child must not again.
    child_env[LOGS_PREPARED_ENV] = "1"
    with open(log_path, "ab") as log_fh:
        child = subprocess.Popen(
            child_cmd,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            close_fds=True,
            creationflags=creationflags,
            env=child_env,
        )

    # The child writes the lock just before it starts uvicorn. Wait for it (a
    # frozen-Windows cold start is slower than the 5s POSIX budget), then report
    # the real port/token straight from the lock.
    _wait_for_runtime_lock(settings.lock_path, timeout=30.0)
    lock = lock_records._read_lock(settings.lock_path)
    if not lock or not isinstance(lock.get("port"), int):
        print(
            f"error: detached runtime did not start (pid {child.pid}); see {log_path}",
            file=sys.stderr,
        )
        sys.exit(1)

    payload: dict[str, Any] = {
        "port": lock["port"],
        "pid": lock.get("pid", child.pid),
        "version": lock.get("version", get_runtime_version()),
    }
    token = lock.get("token")
    if isinstance(token, str) and token:
        payload["token"] = token
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def serve(
    settings: RuntimeSettings,
    *,
    port: int | None = None,
    print_port_and_detach: bool = False,
    require_auth: bool = False,
    reload: bool = False,
) -> None:
    """Start the runtime daemon."""
    if reload and os.environ.get("CAIRNLY_RUNTIME_NO_RELOAD") == "1":
        reload = False

    # Windows has no os.fork(), so the detach path can't double-fork. Hand off to
    # a launcher that spawns a windowless foreground child and reports its port;
    # the child re-enters serve() without --print-port-and-detach and runs the
    # normal foreground path. Must come *before* the start lock — the launcher
    # never serves, only the child holds the FileLock.
    if print_port_and_detach and sys.platform == "win32":
        _spawn_detached_windows(settings, port=port, require_auth=require_auth)
        return

    try:
        start_lock = _acquire_runtime_start_lock(settings)
    except TimeoutError as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)

    try:
        # Discovery verifies process identity separately from its HTTP port.
        # A record with proven PID reuse is retired; a live healthy daemon
        # causes an early exit; a live but unhealthy daemon is an error — the
        # caller should stop it explicitly before starting a new one.
        status = discovery._runtime_status(settings)
        if status.get("storage_conflict") or status.get("shared_runtime"):
            print(
                "error: this data directory belongs to another Runtime instance. "
                "Stop that instance before launching this one.",
                file=sys.stderr,
            )
            sys.exit(1)
        if status.get("running"):
            if status.get("healthy"):
                print(
                    f"Runtime daemon already running on port {status['port']} "
                    f"(lock: {settings.lock_path})"
                )
                sys.exit(0)
            # Running but unhealthy — refuse to start a duplicate.
            print(
                f"error: a daemon (pid {status.get('pid')}) is running but unhealthy on port {status.get('port')}. "
                f"Stop it first with `stop` before starting a new one.",
                file=sys.stderr,
            )
            sys.exit(1)

        settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)

        log_path = settings.runtime_log_path
        # Started by a launcher that opened runtime.log for this process and
        # began the start's files: doing it again would move the file this
        # process writes into aside. Popped so nothing this serves inherits it.
        if os.environ.pop(LOGS_PREPARED_ENV, None) != "1":
            runtime_logs._prepare_runtime_log_files(settings)

        token: str | None = secrets.token_urlsafe(32) if require_auth else None

        # Bind the listening socket up-front so the OS assigns the port
        # atomically and the *same* socket is handed to uvicorn below (no
        # probe-then-rebind race). In the detach path the socket is bound here
        # in the parent and inherited by the forked grandchild that serves.
        # Reload mode is the exception: its supervisor binds its own socket, so
        # we only need to discover a port number there.
        serve_socket: _socket.socket | None = None
        if reload:
            if port is not None:
                effective_port = port
            else:
                probe = _bind_listen_socket("127.0.0.1", 0)
                effective_port = probe.getsockname()[1]
                probe.close()
        else:
            serve_socket = _bind_listen_socket("127.0.0.1", port if port is not None else 0)
            effective_port = serve_socket.getsockname()[1]

        if print_port_and_detach:
            os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")

            try:
                first_fork_pid = os.fork()
            except OSError as exc:
                print(f"fork failed: {exc}", file=sys.stderr)
                sys.exit(1)
            if first_fork_pid > 0:
                try:
                    os.waitpid(first_fork_pid, 0)
                except ChildProcessError:
                    pass
                sys.exit(0)

            try:
                os.setsid()
                second_fork_pid = os.fork()
            except OSError as exc:
                print(f"second fork failed: {exc}", file=sys.stderr)
                sys.exit(1)
            if second_fork_pid > 0:
                _wait_for_runtime_lock(settings.lock_path)
                sys.exit(0)

            payload: dict[str, Any] = {
                "port": effective_port,
                "pid": os.getpid(),
                "version": get_runtime_version(),
            }
            if token is not None:
                payload["token"] = token
            try:
                sys.stdout.write(json.dumps(payload) + "\n")
                sys.stdout.flush()
            except (OSError, BrokenPipeError):
                pass

            try:
                log_fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
                os.dup2(log_fd, 0)
                os.dup2(log_fd, 1)
                os.dup2(log_fd, 2)
                os.close(log_fd)
            except OSError:
                try:
                    devnull = os.open(os.devnull, os.O_RDWR)
                    os.dup2(devnull, 0)
                    os.dup2(devnull, 1)
                    os.dup2(devnull, 2)
                    os.close(devnull)
                except OSError:
                    pass

        pid = os.getpid()
        published_record = lock_records._write_lock(
            settings.lock_path,
            pid,
            effective_port,
            token=token,
            reload=reload,
            scope_user_id=settings.scope_user_id,
            db_path=settings.db_path,
        )
    finally:
        start_lock.release()

    logger.info(
        "Runtime daemon starting",
        pid=pid,
        port=effective_port,
        db=str(settings.db_path),
        lock=str(settings.lock_path),
        require_auth=require_auth,
        detached=print_port_and_detach,
    )
    launching._log_interpreter_isolation()

    # Launchers redirect this process's stdio into runtime.log and rotate it
    # only before a start; cap it while serving. In reload mode this is the
    # supervisor, which shares the file with its workers.
    log_rotator = StdioLogRotator.for_redirected_stdio(settings.runtime_log_path)
    if log_rotator is not None:
        log_rotator.start()

    try:
        if reload:
            # Uvicorn reload mode: re-imports the factory on each change.
            # Do NOT build the app in the supervisor — the worker process
            # creates its own via the factory, avoiding duplicate DB/engine
            # initialization in the parent.
            import uvicorn

            package_dir = Path(__file__).resolve().parents[1]
            uvicorn.run(
                "local_runtime.main:create_dev_app",
                host="127.0.0.1",
                port=effective_port,
                reload=True,
                reload_dirs=[str(package_dir)],
                factory=True,
                log_level="info",
                use_colors=False,
            )
        else:
            import uvicorn

            try:
                from local_runtime.main import create_runtime_app
            except ImportError as exc:
                launching._report_runtime_import_failure(exc)
                raise

            from local_runtime.runtime.http_router import set_uvicorn_server

            app = create_runtime_app(
                settings,
                auth_token=token,
                runtime_port=effective_port,
                before_migration=lambda: stopping._prepare_database_migration(settings),
            )
            config = uvicorn.Config(
                app,
                log_level=None,
                log_config=runtime_logs._uvicorn_log_config(settings),
                access_log=True,
            )
            server = uvicorn.Server(config)
            # Hand the server to the shutdown route so POST /api/runtime/shutdown
            # can flip should_exit for a graceful, in-band stop.
            set_uvicorn_server(server)

            # Request a graceful stop on SIGTERM/SIGINT by flipping should_exit.
            # uvicorn's own capture_signals does this while serving, but it
            # *restores the prior handler* when serving ends — and in the
            # double-forked daemon that prior handler is SIG_DFL, whose default
            # action terminates the process during teardown *before* the
            # `finally` below can remove the lock. Installing our own handler
            # makes the restored handler a safe should_exit setter instead of
            # SIG_DFL, so shutdown always unwinds cleanly. (signal.signal only
            # works on the main thread; harmless if it can't be set.)
            def _request_graceful_exit(_signum: int, _frame: object) -> None:
                server.should_exit = True

            for _sig in (signal.SIGTERM, signal.SIGINT):
                try:
                    signal.signal(_sig, _request_graceful_exit)
                except (ValueError, OSError):
                    pass

            assert serve_socket is not None  # always bound in the non-reload path
            server.run(sockets=[serve_socket])
            if not server.started:
                raise typer.Exit(code=3)
    finally:
        if log_rotator is not None:
            log_rotator.stop()
        lock_records._remove_lock(settings.lock_path, expected=published_record)
