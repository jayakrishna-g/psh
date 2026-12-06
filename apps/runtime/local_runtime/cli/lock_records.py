"""Runtime lock records: read, publish, and remove ``runtime.lock`` files."""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import psutil
from filelock import FileLock, Timeout

from local_runtime.cli import processes
from local_runtime.runtime.process_identity import process_start_marker
from local_runtime.version import get_runtime_version


def _read_lock(lock_path: Path) -> dict[str, Any] | None:
    try:
        payload = json.loads(lock_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return payload if isinstance(payload, dict) else None


def _write_lock(
    lock_path: Path,
    pid: int,
    port: int,
    *,
    token: str | None = None,
    reload: bool = False,
    scope_user_id: str | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """Publish one generation, serialized with conditional cleanup."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    client_id = os.environ.get("CAIRNLY_RUNTIME_CLIENT_ID") or os.environ.get("CAIRNLY_RUNTIME_INSTANCE")
    client_uid = os.environ.get("CAIRNLY_RUNTIME_CLIENT_UID")
    client_uid_hash = os.environ.get("CAIRNLY_RUNTIME_CLIENT_UID_HASH")
    runtime_instance_id = os.environ.get("CAIRNLY_RUNTIME_INSTANCE_ID")
    platform_key = os.environ.get("CAIRNLY_RUNTIME_PLATFORM_KEY")
    pyapp_launcher = os.environ.get("PYAPP")
    payload: dict[str, Any] = {
        "pid": pid,
        "port": port,
        "started_at": datetime.now(UTC).isoformat(),
        "version": get_runtime_version(),
        "scope_user_id": scope_user_id,
        "storage_owner_protocol": 1,
    }
    try:
        payload["process_started_at"] = psutil.Process(pid).create_time()
    except psutil.Error:
        pass
    marker = process_start_marker(pid)
    if marker is not None:
        payload["process_start_marker"] = marker
    if db_path is not None:
        payload["db_path"] = str(db_path.resolve())
    if client_id:
        payload["client_id"] = client_id
    if client_uid:
        payload["client_uid"] = client_uid
    if client_uid_hash:
        payload["client_uid_hash"] = client_uid_hash
    if runtime_instance_id:
        payload["runtime_instance_id"] = runtime_instance_id
    if platform_key:
        payload["platform_key"] = platform_key
    if pyapp_launcher:
        payload["pyapp_launcher"] = pyapp_launcher
    if token is not None:
        payload["token"] = token
    if reload:
        payload["reload"] = True
    # Atomic publish: write a temp file (chmod before the rename so the final
    # file is born 0600) then os.replace, which is atomic on POSIX + Windows
    # within the same directory. Unsynchronized readers (incl. the Python
    # `status` command TS polls every ~200ms) never observe a torn file.
    with _record_publication_lock(lock_path):
        tmp_path = lock_path.with_name(f"{lock_path.name}.{os.getpid()}.tmp")
        tmp_path.write_text(json.dumps(payload), encoding="utf-8")
        try:
            if token is not None:
                try:
                    tmp_path.chmod(0o600)
                except OSError:
                    pass
            os.replace(tmp_path, lock_path)
        finally:
            tmp_path.unlink(missing_ok=True)
    return payload


def _record_publication_lock(lock_path: Path) -> FileLock:
    # Separate from lifecycle/start locks: never held while waiting for a worker
    # to exit or start. All new publishers and cleaners share this short lock.
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    return FileLock(lock_path.with_name(f"{lock_path.name}.record.lock"), timeout=5)


def _remove_lock(lock_path: Path, *, expected: dict[str, Any]) -> None:
    """Retire only the inspected generation, atomically against our publishers."""
    try:
        with _record_publication_lock(lock_path):
            if _read_lock(lock_path) == expected:
                lock_path.unlink(missing_ok=True)
    except (OSError, Timeout):
        pass


def _check_existing_daemon(lock_path: Path) -> int | None:
    """Return the port if a healthy daemon is already running."""
    lock = _read_lock(lock_path)
    if lock is None:
        return None

    pid = lock.get("pid")
    port = lock.get("port")

    if not isinstance(pid, int) or not isinstance(port, int):
        return None

    if not processes._is_process_alive(pid):
        _remove_lock(lock_path, expected=lock)
        return None

    return port
