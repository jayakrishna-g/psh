"""Discover pre-lease writers after their versioned launch record is lost.

Used during handover and before opening storage, never by status polling.
Process environment is inspected locally; credentials are never returned.
"""

from __future__ import annotations

import os
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

import psutil
from local_runtime.runtime.process_identity import process_start_marker, recorded_process_matches
from local_runtime.settings import runtime_install_root

if TYPE_CHECKING:
    from collections.abc import Collection

    from local_runtime.settings import RuntimeSettings

# Executables that can serve a Runtime: a Python interpreter or a launcher.
_RUNTIME_EXECUTABLE = re.compile(
    r"python(?:\d+(?:\.\d+)*)?w?(?:\.exe)?|cairnly-local-runtime(?:-beta|-dev)?(?:\.exe)?"
)


class LegacyDiscoveryError(RuntimeError):
    def __init__(self, pid: int, reason: str) -> None:
        self.pid = pid
        self.reason = reason
        super().__init__(
            "Cairnly could not safely identify or stop the previous Runtime. "
            "Restart your computer, then reopen Cairnly. Your chats are preserved."
        )


def _absolute(value: str | None) -> Path | None:
    if not value:
        return None
    path = Path(value)
    return path.resolve() if path.is_absolute() else None


def _has_serving_child(process: psutil.Process, command: list[str], database: Path, records: list[dict[str, Any] | None], observed_pids: set[int]) -> bool:
    """Recognize a redirector only through a birth-verified serving child.

    Windows venv/PyApp launchers retain serve's argv but never open SQLite.
    An orphan or an unrelated child is not evidence of a managed owner.
    """
    parent = {"process_started_at": process.create_time()}
    if marker := process_start_marker(process.pid):
        parent["process_start_marker"] = marker
    for child in process.children(recursive=True):
        try:
            # A child born after process enumeration would otherwise be omitted
            # from both paths. Keep its launcher ambiguous until a fresh probe.
            if child.pid not in observed_pids:
                continue
            identity = {"process_started_at": child.create_time()}
            if marker := process_start_marker(child.pid):
                identity["process_start_marker"] = marker
            # The redirector can substitute the interpreter executable; the
            # invocation, including scope and mode flags, must remain exact.
            if child.cmdline()[1:] != command[1:]:
                continue
            if not _RUNTIME_EXECUTABLE.fullmatch(Path(child.exe()).name.lower()):
                continue
            known = any(record and record.get("pid") == child.pid
                        and recorded_process_matches(child, record) is True for record in records)
            if not known and not any(_absolute(file.path) == database for file in child.open_files()):
                continue
            if (recorded_process_matches(child, identity) is True
                    and recorded_process_matches(process, parent) is True):
                return True
        except psutil.NoSuchProcess:
            continue
    return False


def unrecorded_runtime_processes(settings: RuntimeSettings, *, excluded_pids: Collection[int] = ()) -> list[dict]:
    from local_runtime.cli.discovery import _launch_record_covers_process, _record_covers_owner
    from local_runtime.cli.lock_records import _read_lock
    from local_runtime.cli.stopping import (
        _database_runtime_lock_paths,
        _legacy_runtime_process_matches,
    )
    from local_runtime.runtime.ownership import StorageOwner

    root = runtime_install_root().resolve()
    database = settings.db_path.resolve()
    records = [_read_lock(path) for path in _database_runtime_lock_paths(settings)]
    # A Windows redirector may have a launch receipt but no database handle.
    # Receipts are startup hints, not serving-owner records: a stale receipt
    # must not hide a writer whose canonical instance record was removed.
    launch_paths = {settings.lock_path.with_suffix(".launch.json")}
    try:
        launch_paths.update((root / "instances").glob("*/runtime.launch.json"))
    except OSError:
        pass
    launches = [(path.resolve(), _read_lock(path)) for path in launch_paths]
    current_launch = settings.lock_path.with_suffix(".launch.json").resolve()
    owner = StorageOwner.discover(settings.resolved_data_dir, settings.db_path)
    if owner is not None:
        records.append(owner)
        if isinstance(owner.get("runtime_lock"), str):
            path = Path(owner["runtime_lock"]).with_suffix(".launch.json")
            launches.append((path.resolve(), _read_lock(path)))
        supervisor = owner.get("supervisor")
        # A reload supervisor does not open the database. Its launch record can
        # live outside the default instances tree (or disappear on upgrade).
        # The live data owner already records it; require current birth identity
        # and worker ancestry before excluding it from legacy discovery.
        if isinstance(supervisor, dict) and _record_covers_owner({**supervisor, "reload": True}, owner):
            records.append(supervisor)
    excluded = {os.getpid(), *excluded_pids}
    found = []
    processes = list(psutil.process_iter())
    observed_pids = {process.pid for process in processes}
    # Many processes share an executable (browser helpers, shells); resolve
    # each path once per scan.
    executables: dict[str, tuple[Path, bool]] = {}
    for process in processes:
        if process.pid in excluded:
            continue
        managed = False
        recognized = False
        try:
            if not process.is_running():
                continue
            # Only processes using this installation can become ambiguous when
            # the OS denies argv/environment inspection. Other applications
            # must never block startup just because their metadata is private.
            raw_executable = process.exe()
            if raw_executable not in executables:
                resolved = Path(raw_executable).resolve()
                executables[raw_executable] = (resolved, resolved.is_relative_to(root))
            executable, managed = executables[raw_executable]
            if not managed and not _RUNTIME_EXECUTABLE.fullmatch(executable.name.lower()):
                # Every check below ends in `continue` for such a process, so
                # skip its status, argv and birth-time reads: most of the scan.
                continue
            if process.status() in (psutil.STATUS_ZOMBIE, psutil.STATUS_DEAD):
                continue
            command = process.cmdline()
            scope = None
            for index, arg in enumerate(command):
                if arg == "--user-id" and index + 1 < len(command):
                    scope = command[index + 1]
                elif arg.startswith("--user-id="):
                    scope = arg.split("=", 1)[1]
            identity = {
                "pid": process.pid,
                "process_started_at": process.create_time(),
                "started_at": datetime.now(UTC).isoformat(),
                "scope_user_id": scope,
            }
            if not _legacy_runtime_process_matches(process, identity):
                continue
            if not _RUNTIME_EXECUTABLE.fullmatch(executable.name.lower()):
                continue  # argv[0] alone cannot turn another executable into Python.
            if any(
                record
                and record.get("pid") == process.pid
                and recorded_process_matches(process, record) is not False
                for record in records
            ):
                continue  # Normal record discovery is responsible for this owner.
            recognized = True
            environment = process.environ()
            base = _absolute(environment.get("CAIRNLY_DATA_DIR") or environment.get("CAIRNLY_HOME"))
            if base is None:
                if not managed:
                    continue
                raise LegacyDiscoveryError(process.pid, "data_path_unverified")
            data = base / scope if scope else base
            configured_db = _absolute(environment.get("DB_PATH")) or data / "cairnly.db"
            if data.resolve() != settings.resolved_data_dir.resolve() and configured_db != database:
                continue
            # Environment identifies the intended directory, but the open
            # database proves which store this process actually uses.
            if not any(_absolute(item.path) == database for item in process.open_files()):
                if _has_serving_child(process, command, database, records, observed_pids):
                    continue  # The worker is checked independently or by its owner record.
                if any(
                    receipt and receipt.get("pid") == process.pid
                    and recorded_process_matches(process, receipt) is True
                    and (path == current_launch or any(
                        record and isinstance(record_pid := record.get("pid"), int)
                        and record_pid != process.pid
                        and _launch_record_covers_process(receipt, record_pid)
                        and recorded_process_matches(psutil.Process(record["pid"]), record) is not False
                        for record in records
                    ))
                    for path, receipt in launches
                ):
                    # This instance's pending launch is handled by normal
                    # discovery; a foreign redirector needs a known descendant.
                    # An idle orphan with no open DB is still ambiguous.
                    continue
                raise LegacyDiscoveryError(process.pid, "database_unverified")
            if "--reload" in command:
                raise LegacyDiscoveryError(process.pid, "reload_owner_unverified")
            marker = process_start_marker(process.pid)
            if marker is not None:
                identity["process_start_marker"] = marker
            if recorded_process_matches(process, identity) is not True:
                raise LegacyDiscoveryError(process.pid, "process_changed")
            found.append(
                {
                    **identity,
                    "executable_path": str(executable),
                    "legacy_discovered": True,
                    "db_path": str(database),
                    "data_root": str(data.resolve()),
                    **{
                        key: environment.get(env)
                        for key, env in {
                            "version": "CAIRNLY_RUNTIME_VERSION",
                            "client_id": "CAIRNLY_RUNTIME_CLIENT_ID",
                            "client_uid": "CAIRNLY_RUNTIME_CLIENT_UID",
                            "runtime_instance_id": "CAIRNLY_RUNTIME_INSTANCE_ID",
                            "runtime_lock": "CAIRNLY_RUNTIME_INSTANCE_DIR",
                            "runtime_home": "CAIRNLY_RUNTIME_HOME",
                            "instance_name": "CAIRNLY_RUNTIME_INSTANCE",
                            "log_id": "CAIRNLY_RUNTIME_LOG_ID",
                        }.items()
                    },
                }
            )
        except psutil.NoSuchProcess:
            continue
        except (psutil.AccessDenied, OSError) as exc:
            if managed:
                raise LegacyDiscoveryError(process.pid, "process_access_denied") from exc
            # A recognized source Runtime with unreadable environment/files is
            # also ambiguous. It may have a custom installation directory.
            if recognized:
                raise LegacyDiscoveryError(process.pid, "process_access_denied") from exc
    return found
