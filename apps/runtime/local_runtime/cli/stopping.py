"""Stopping runtime daemons, and clearing every daemon off a database before migration."""

from __future__ import annotations

import os
import re
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx2
import psutil

from local_runtime.cli import daemon_ops, discovery, lock_records, probes, processes
from local_runtime.network.http import make_local_sync_http_client
from local_runtime.runtime.process_identity import process_start_marker, recorded_process_matches
from local_runtime.settings import RuntimeSettings, runtime_install_root
from local_runtime.version import get_runtime_version


def _stop_configured_runtime(
    settings: RuntimeSettings, *, force: bool = False, expected_process: dict[str, Any] | None = None,
) -> bool:
    current = discovery._runtime_status(settings)
    if current.get("storage_conflict") or current.get("shared_runtime"):
        print(
            "error: this data directory belongs to another Runtime instance. "
            "Stop that instance directly before replacing it.",
            file=sys.stderr,
        )
        return False
    owner, record, path, source = discovery._runtime_discovery(settings)
    if force and record is None:
        # A vanished descriptor is not proof that the confirmed process exited.
        # Without a current ownership record there is no permission to signal it.
        if expected_process is None or processes._is_process_alive(expected_process["pid"]):
            raise daemon_ops.DaemonCommandError(
                "runtime_stop_target_changed", "The confirmed Runtime is still active but its ownership cannot be verified. "
                "No process was stopped; retry the connection.",
            )
    if force and record is not None:
        try:
            matches = (expected_process is not None and record.get("pid") == expected_process.get("pid")
                       and recorded_process_matches(psutil.Process(record["pid"]), expected_process) is True)
        except (psutil.Error, KeyError):
            matches = False
        if not matches:
            raise daemon_ops.DaemonCommandError(
                "runtime_stop_target_changed", "The Runtime changed after the failed connection. No process was stopped; retry the connection.",
            )

    def stop_record(record_path: Path, *, record: dict[str, Any]) -> bool:
        return _stop_existing(record_path, record=record, force=True) if force else _stop_existing(record_path, record=record)

    if owner is not None and (
        (owner.get("runtime_lock") != str(settings.lock_path.resolve()) and not discovery._complete_storage_owner(settings, owner))
        or owner.get("data_root") != str(settings.resolved_data_dir.resolve())
        or owner.get("database") != str(settings.db_path.resolve())
    ):
        raise daemon_ops.DaemonCommandError(
            "runtime_stop_failed", "Cannot verify that the storage owner belongs to this Runtime.",
            details={"reason": "owner_unverified", "pid": owner.get("pid")},
        )
    before = _stop_identity(record, path, source)
    launch_wrappers = []
    serving_worker = (
        dict(owner) if owner is not None and record is not None
        and owner.get("pid") != record.get("pid") and discovery._record_covers_owner(record, owner)
        else None
    )
    if record is not None:
        # A receipt and a canonical record may coexist during startup, but
        # must identify the same process (or a verified reload supervisor).
        for candidate_path in dict.fromkeys((path, settings.lock_path, settings.lock_path.with_suffix(".launch.json"))):
            candidate = discovery._live_record(candidate_path)
            if (candidate is not None and candidate_path.name.endswith(".launch.json")
                    and discovery._launch_record_covers_process(candidate, record["pid"])):
                launch_wrappers.append((candidate_path, candidate))
                continue
            if candidate is not None and not (
                discovery._record_covers_owner(record, candidate) or discovery._record_covers_owner(candidate, record)
            ):
                raise daemon_ops.DaemonCommandError(
                    "runtime_stop_failed",
                    "Runtime records identify different live processes. No process was stopped. "
                    "Quit other Cairnly instances, then retry.",
                    details={"reason": "conflicting_records", "before": before,
                             "conflicting": _stop_identity(candidate, candidate_path, "record")},
                )
        if source == "launch":
            # Cancelling a pre-port launch must also stop the interpreter below
            # a Windows redirector. Capture birth identities before signalling;
            # _stop_existing revalidates each one before escalation.
            try:
                launcher = psutil.Process(record["pid"])
                if recorded_process_matches(launcher, record) is not True:
                    raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Cannot verify the pending Runtime launcher.")
                descendants = []
                for process in launcher.children(recursive=True):
                    child_record = {"pid": process.pid, "process_started_at": process.create_time()}
                    marker = process_start_marker(process.pid)
                    if marker is not None:
                        child_record["process_start_marker"] = marker
                    descendants.append(child_record)
                if recorded_process_matches(launcher, record) is not True:
                    raise daemon_ops.DaemonCommandError("runtime_stop_failed", "The pending Runtime launcher changed.")
                for child_record in reversed(descendants):
                    if not stop_record(path, record=child_record):
                        raise daemon_ops.DaemonCommandError("runtime_stop_failed", "The pending Runtime interpreter did not exit.")
            except psutil.NoSuchProcess:
                pass
            except psutil.Error as exc:
                raise daemon_ops.DaemonCommandError("runtime_stop_failed", "Cannot inspect the pending Runtime process tree.") from exc
        if not stop_record(path, record=record):
            raise daemon_ops.DaemonCommandError(
                "runtime_stop_failed", "The previous Runtime did not exit after shutdown, terminate, and kill. "
                "Quit other Cairnly instances, then retry.",
                retryable=False,
                details={"reason": "process_survived", "before": before, "stage": "kill",
                         **_verified_force_stop_target(record)},
            )
        if serving_worker is not None and not stop_record(path, record=serving_worker):
            # TerminateProcess on Windows does not run the supervisor's signal
            # handler. Stop only the worker verified before supervisor shutdown;
            # its captured birth identity fences PID reuse and replacement.
            raise daemon_ops.DaemonCommandError("runtime_stop_failed", "The verified Runtime worker did not exit.")
        # The redirector normally exits as soon as its interpreter exits. Never
        # signal an ancestor merely to remove the launch hint.
        for launch_path, launch_record in launch_wrappers:
            if processes._wait_for_exit(launch_record["pid"], 2.0):
                lock_records._remove_lock(launch_path, expected=launch_record)
    # This is part of stop's contract, including standalone stop --json and
    # fresh-install callers. Never chase or kill an independently started owner.
    after = discovery._runtime_status(settings)
    if after.get("running"):
        raise daemon_ops.DaemonCommandError(
            "runtime_stop_failed", "A Runtime is active after stopping the previous instance. "
            "Another instance may have started; quit it and retry.",
            details={"reason": "runtime_replaced", "before": before,
                     "after": {key: after.get(key) for key in
                               ("pid", "lock_path", "record_source", "storage_owner_id")}},
        )
    from local_runtime.runtime.ownership import StorageOwner

    # A killed Linux process can be observable as a zombie before its final
    # threads release the file descriptions holding the storage leases. Give
    # that verified stop a bounded drain period, using the actual lease as the
    # authority. Do not signal a replacement or remove lock files to force it.
    release_deadline = time.monotonic() + (2.0 if record is not None else 0.0)
    while not StorageOwner.storage_available(settings.resolved_data_dir, settings.db_path):
        if time.monotonic() >= release_deadline:
            raise daemon_ops.DaemonCommandError(
                "runtime_stop_failed",
                "Runtime storage is still locked, but its owner could not be verified. "
                "Quit other Cairnly instances, then retry.",
                details={"reason": "storage_still_owned", "before": before},
            )
        time.sleep(0.05)
    if force and expected_process is not None and processes._is_process_alive(expected_process["pid"]):
        raise daemon_ops.DaemonCommandError(
            "runtime_stop_target_changed", "The confirmed Runtime process has not exited, or its PID was replaced. "
            "No replacement process was stopped; retry the connection.",
        )
    return True


def _stop_identity(record: dict[str, Any] | None, path: Path, source: str) -> dict[str, Any]:
    # Deliberate allowlist: launch records can contain bearer tokens and client
    # metadata. None of that belongs in a UI error or diagnostic report.
    return {"lock_path": str(path), "record_source": source,
            **{key: (record or {}).get(key) for key in
               ("pid", "process_started_at", "process_start_marker", "owner_id")}}


def _verified_force_stop_target(record: dict[str, Any]) -> dict[str, Any]:
    """Offer recovery only for the same process that still owns this record."""
    try:
        process = psutil.Process(record["pid"])
        if recorded_process_matches(process, record) is True:
            return {"force_stop_target": {"pid": process.pid, "process_started_at": process.create_time()}}
    except (psutil.Error, KeyError):
        pass
    return {}


def _legacy_runtime_process_matches(process: psutil.Process, lock: dict[str, Any]) -> bool:
    """Identify a pre-start-time Runtime without trusting PID liveness alone.

    Legacy records include the time the daemon published its lock. A process
    created after that publication cannot be its owner. Also require a real
    Runtime serve invocation for the recorded user scope, not arbitrary argv
    containing the module name. Missing or unreadable evidence fails closed.
    """
    started_at = lock.get("started_at")
    if not isinstance(started_at, str):
        return False
    try:
        published = datetime.fromisoformat(started_at)
        # Compare the publication and current time at the same precision.
        # On Windows an ISO microsecond can round just above time.time() even
        # within the same clock tick; that must not hide a live legacy writer.
        if (published.tzinfo is None or not 0 < process.create_time() <= published.timestamp()
                or published > datetime.now(UTC)):
            return False
        command = process.cmdline()
        if not command:
            return False
        def basename(value: str) -> str:
            return re.split(r"[/\\]", value)[-1].lower()
        entries = {"cairnly-local-runtime", "cairnly-local-runtime-beta", "cairnly-local-runtime-dev"}
        entries |= {f"{entry}.exe" for entry in entries}
        program, args = basename(command[0]), command[1:]
        if re.fullmatch(r"python(?:\d+(?:\.\d+)*)?(?:w)?(?:\.exe)?", program):
            # Skip interpreter flags, including the ones that take a value
            # (``-X utf8`` from ``_runtime_interpreter_argv``, or ``-Xutf8``).
            while args:
                if args[0] in {"-I", "-u", "-B", "-E", "-s", "-S", "-P"}:
                    args = args[1:]
                elif args[0] in {"-X", "-W"} and len(args) > 1:
                    args = args[2:]
                elif args[0][:2] in {"-X", "-W"} and len(args[0]) > 2:
                    args = args[1:]
                else:
                    break
            if len(args) >= 2 and args[0] == "-m" and args[1] in {"local_runtime", "local_runtime.__main__"}:
                args = args[2:]
            elif args and basename(args[0]) in entries:
                args = args[1:]
            else:
                return False
        elif program not in entries:
            return False
        if not args or args[0] != "serve":
            return False
        scopes = []
        for index, arg in enumerate(args[1:], 1):
            if arg == "--user-id":
                if index + 1 >= len(args):
                    return False
                scopes.append(args[index + 1])
            elif arg.startswith("--user-id="):
                scopes.append(arg.split("=", 1)[1])
        return len(scopes) <= 1 and (scopes[0] if scopes else None) == lock.get("scope_user_id")
    except (ValueError, OverflowError, OSError, psutil.Error):
        return False


def _stop_existing(lock_path: Path, *, record: dict[str, Any] | None = None, force: bool = False) -> bool:
    """Stop the existing daemon if running.

    Cross-platform, graceful-first: ask the daemon to shut itself down via the
    in-band HTTP endpoint (uvicorn unwinds → lifespan cleanup runs), then
    escalate with psutil ``terminate()`` → ``kill()`` (SIGTERM/SIGKILL on
    POSIX, TerminateProcess on Windows). Only removes the lock after confirming
    the process is gone.

    Returns True if the daemon was stopped (or was not running), False if a
    normal stop needs another attempt. Force failures and ambiguous/denied
    identity raise a structured refusal. Force only skips graceful waits;
    it never bypasses identity verification.
    """
    lock = record if record is not None else lock_records._read_lock(lock_path)
    if lock is None:
        return True
    pid = lock.get("pid")
    if not isinstance(pid, int):
        return True
    if not processes._is_process_alive(pid):
        lock_records._remove_lock(lock_path, expected=lock)
        return True

    # Confirm the recorded port actually belongs to *our* daemon before any
    # port-targeted action. A stale lock can carry a reused PID *and* a reused
    # port; without this check the graceful POST below could shut down an
    # unrelated Cairnly runtime now listening on that port. Mirrors the health-PID
    # guard in _runtime_status().
    port = lock.get("port")
    health = probes._fetch_health(port) if isinstance(port, int) else None
    health_pid = health.get("pid") if isinstance(health, dict) else None
    health_pid_matches = isinstance(health_pid, int) and (
        health_pid == pid
        or (
            lock.get("reload") is True
            and processes._is_descendant_process(health_pid, pid)
        )
    )

    # A PID alone is not an identity. In particular, an unreachable health
    # endpoint must not turn a stale lock into permission to kill a reused PID.
    process_matches = False
    proc = None
    try:
        # Capture psutil's PID/birth-time identity before the graceful wait.
        # Reconstructing it afterward could target a process that reused the PID.
        proc = psutil.Process(pid)
        identity = recorded_process_matches(proc, lock)
        if identity is False:
            if lock_records._read_lock(lock_path) == lock:
                lock_records._remove_lock(lock_path, expected=lock)
            return True
        if "process_started_at" in lock or "process_start_marker" in lock:
            process_matches = identity is True
        else:
            process_matches = health_pid_matches or _legacy_runtime_process_matches(proc, lock)
        if lock.get("legacy_discovered") is True:
            process_matches = (process_matches
                               and str(Path(proc.exe()).resolve()) == lock.get("executable_path")
                               and _legacy_runtime_process_matches(proc, lock))
    except psutil.NoSuchProcess:
        lock_records._remove_lock(lock_path, expected=lock)
        return True
    except psutil.Error:
        pass
    if not process_matches:
        raise daemon_ops.DaemonCommandError(
            "runtime_stop_failed",
            f"Cannot verify daemon identity for PID {pid}; no process was signalled.",
            details={"reason": "identity_unverified", "pid": pid, "lock_path": str(lock_path)},
        )

    print(f"Stopping existing daemon (PID {pid})...")

    # 1. Graceful in-band shutdown — only when /health confirmed the port is
    #    ours. If /health didn't answer (health_pid is None) we skip the POST
    #    and fall through to the PID-targeted escalation, which still stops a
    #    hung daemon.
    if not force and isinstance(port, int) and health_pid_matches:
        try:
            with make_local_sync_http_client(timeout=2) as client:
                client.post(f"http://127.0.0.1:{port}/api/runtime/shutdown")
        except httpx2.HTTPError:
            pass
        if processes._wait_for_exit(pid, 5.0):
            lock_records._remove_lock(lock_path, expected=lock)
            return True

    # 2. Escalate via psutil: terminate, then kill.
    assert proc is not None  # Identity was captured before graceful shutdown.
    denied = False
    if not force:
        print(f"Daemon (PID {pid}) did not exit after shutdown request, terminating...")
        try:
            proc.terminate()
        except psutil.NoSuchProcess:
            lock_records._remove_lock(lock_path, expected=lock)
            return True
        except psutil.AccessDenied:
            denied = True
        if processes._wait_for_exit(pid, 3.0):
            lock_records._remove_lock(lock_path, expected=lock)
            return True

    print(f"Force-killing daemon (PID {pid})..." if force else f"Daemon (PID {pid}) did not exit after terminate, killing...")
    try:
        proc.kill()
    except psutil.NoSuchProcess:
        lock_records._remove_lock(lock_path, expected=lock)
        return True
    except psutil.AccessDenied:
        denied = True
    if processes._wait_for_exit(pid, 2.0):
        lock_records._remove_lock(lock_path, expected=lock)
        return True

    if not force and not denied:
        return False
    raise daemon_ops.DaemonCommandError(
        "runtime_stop_failed",
        "The operating system denied permission to stop the previous Runtime. Quit the Cairnly instance that started it, then retry."
        if denied else "The previous Runtime did not exit after kill. Its ownership record was preserved; retry or restart the machine.",
        retryable=False,
        details={"reason": "permission_denied" if denied else "process_survived", "pid": pid,
                 "lock_path": str(lock_path), "stage": "kill",
                 **({"force_stop_target": {"pid": pid, "process_started_at": proc.create_time()}} if not denied else {})},
    )


def _normalized_path(path: Path) -> str:
    """Return a comparison-safe absolute path without requiring it to exist."""

    return os.path.normcase(os.path.abspath(os.fspath(path)))


def _runtime_lock_targets_database(
    lock_path: Path,
    settings: RuntimeSettings,
) -> bool | None:
    """Return whether a verified runtime lock owns ``settings.db_path``.

    New lockfiles record the database path directly. Older releases did not,
    so fall back to the scoped user reported by their health endpoint while
    still checking that the responding PID belongs to the lock. The current
    instance lock is always in scope, including terminal-startup runtimes whose
    dependency graph never initialized far enough to report their user scope.
    None means a live legacy record has no verifiable scope; callers opening
    storage must fail closed until that ownership can be established.
    """

    if _normalized_path(lock_path) == _normalized_path(settings.lock_path):
        return True

    lock = lock_records._read_lock(lock_path)
    if lock is None:
        return False

    pid = lock.get("pid")
    if isinstance(pid, int):
        try:
            if recorded_process_matches(psutil.Process(pid), lock) is False:
                if lock_records._read_lock(lock_path) == lock:
                    lock_records._remove_lock(lock_path, expected=lock)
                return False
        except psutil.Error:
            pass

    recorded_db_path = lock.get("db_path")
    if isinstance(recorded_db_path, str) and recorded_db_path:
        return _normalized_path(Path(recorded_db_path)) == _normalized_path(settings.db_path)

    if "scope_user_id" in lock:
        return lock.get("scope_user_id") == settings.scope_user_id

    pid = lock.get("pid")
    port = lock.get("port")
    if not isinstance(pid, int) or not processes._is_process_alive(pid):
        return False
    if not isinstance(port, int):
        return None
    health = probes._fetch_health(port)
    if not isinstance(health, dict):
        return None
    health_pid = health.get("pid")
    if not isinstance(health_pid, int):
        return None
    if health_pid != pid and not (
        lock.get("reload") is True and processes._is_descendant_process(health_pid, pid)
    ):
        return None
    if "scope_user_id" not in health:
        return None
    return health.get("scope_user_id") == settings.scope_user_id


def _database_runtime_lock_paths(settings: RuntimeSettings) -> list[Path]:
    """Discover current and older variant-scoped runtime instance locks."""

    paths = {_normalized_path(settings.lock_path): settings.lock_path}
    instances_root = runtime_install_root() / "instances"
    try:
        for lock_path in instances_root.glob("*/runtime.lock"):
            paths.setdefault(_normalized_path(lock_path), lock_path)
    except OSError:
        # The exact current lock remains actionable even if an installation
        # directory cannot be enumerated (for example during an update).
        pass
    return [paths[key] for key in sorted(paths)]


def _stop_database_runtime_instances(
    settings: RuntimeSettings,
    *,
    exclude_lock_path: Path | None = None,
    preserve_version: str | None = None,
) -> list[Path]:
    """Stop discovered runtimes verified to own this database."""

    failed: list[Path] = []
    excluded = _normalized_path(exclude_lock_path) if exclude_lock_path else None
    for lock_path in _database_runtime_lock_paths(settings):
        if excluded is not None and _normalized_path(lock_path) == excluded:
            continue
        targets_database = _runtime_lock_targets_database(lock_path, settings)
        if targets_database is None:
            failed.append(lock_path)
            continue
        if targets_database is False:
            continue
        if preserve_version is not None:
            lock = lock_records._read_lock(lock_path)
            if lock is not None and lock.get("version") == preserve_version:
                continue
        try:
            stopped = _stop_existing(lock_path)
        except daemon_ops.DaemonCommandError:
            # Migration/rebuild callers need a failed-lock list. They must not
            # escape as a terminal migration error or an unstructured traceback.
            stopped = False
        if not stopped:
            failed.append(lock_path)
    return failed


def _prepare_database_migration(settings: RuntimeSettings) -> None:
    """Quiesce older runtimes immediately before changing ``settings.db_path``."""

    failed = _stop_database_runtime_instances(
        settings,
        exclude_lock_path=settings.lock_path,
        preserve_version=get_runtime_version(),
    )
    if failed:
        detail = ", ".join(str(path) for path in failed)
        raise PermissionError(
            "could not stop stale runtime daemon(s) before database migration: " + detail
        )
