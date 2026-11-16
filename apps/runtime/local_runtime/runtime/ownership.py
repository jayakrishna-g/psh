"""Lifetime, OS-enforced ownership of the Runtime's mutable storage.

The descriptor is a discovery hint, never a lease. Application code must not
unlink held locks; filelock owns acquisition/release and inode-race handling.
Acquire in the serving process before opening *any* persistent store.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import uuid
from contextlib import ExitStack
from pathlib import Path
from typing import TYPE_CHECKING, Any

import psutil
from filelock import FileLock, Timeout
from local_runtime import version as runtime_version
from local_runtime.runtime.process_identity import process_start_marker, recorded_process_matches
from local_runtime.settings import VARIANT

if TYPE_CHECKING:
    from local_runtime.settings import RuntimeSettings


class StorageOwnedError(RuntimeError):
    def __init__(self, path: Path, owner: dict[str, Any] | None = None) -> None:
        self.path = path
        self.owner = owner
        super().__init__(
            f"Runtime storage is already owned ({path}). Connect to its Runtime "
            "or stop that Runtime before starting another writer."
        )

    def envelope(self) -> dict[str, Any]:
        return {
            "code": "runtime_storage_owned",
            "message": str(self),
            "details": {"owner_pid": (self.owner or {}).get("pid"), "owner_lock": str(self.path)},
        }


def _lock_paths(data_root: Path, database: Path) -> list[Path]:
    root, db = data_root.resolve(), database.resolve()
    # The root protects JSONL, Scratchpad, auth, and stream storage. The second
    # lock also covers --db-path overrides shared by otherwise distinct roots.
    return sorted({root / ".runtime-owner.lock", db.with_name(f".{db.name}.runtime-owner.lock")})


def _read_descriptor(path: Path) -> dict[str, Any] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _publish(path: Path, value: dict[str, Any]) -> None:
    fd, temporary = tempfile.mkstemp(prefix=path.name, dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


class StorageOwner:
    def __init__(
        self,
        *,
        data_root: Path,
        database: Path,
        runtime_lock: Path | None = None,
        scope_user_id: str | None = None,
        port: int | None = None,
        auth_token: str | None = None,
    ) -> None:
        self.data_root = data_root.resolve()
        self.database = database.resolve()
        self.owner_id = uuid.uuid4().hex
        self.runtime_lock = runtime_lock.resolve() if runtime_lock else None
        self.scope_user_id = scope_user_id
        self.port = port
        self.auth_token = auth_token
        self.connection_path = self.data_root / ".runtime-connection.json"
        self.lock_paths = _lock_paths(data_root, database)
        self.descriptor_paths = [Path(f"{path}.json") for path in self.lock_paths]
        self._locks: list[FileLock] = []

    @classmethod
    def storage_available(cls, data_root: Path, database: Path) -> bool:
        """Verify the stopped postcondition even when descriptor JSON is missing."""
        try:
            with ExitStack() as acquired:
                for path in _lock_paths(data_root, database):
                    if path.parent.exists():
                        acquired.enter_context(FileLock(path, timeout=0, mode=0o600, thread_local=False))
                return True
        except (OSError, Timeout):
            return False

    @classmethod
    def discover(cls, data_root: Path, database: Path) -> dict[str, Any] | None:
        """Find a live descriptor backed by a held lease; HTTP still needs verification."""
        for path in _lock_paths(data_root, database):
            value = _read_descriptor(Path(f"{path}.json"))
            if value is None:
                continue
            try:
                # A crash during descriptor cleanup can leave a live PID (or
                # zombie) in JSON after the OS lease was released. Probe with
                # the same lock implementation; never unlink the lock ourselves.
                probe = FileLock(path, timeout=0, mode=0o600, thread_local=False)
                try:
                    with probe:
                        continue
                except Timeout:
                    pass
                except OSError:
                    # Lack of permission is not proof that storage is free.
                    pass
                value = _read_descriptor(Path(f"{path}.json"))
                if value is None:
                    continue
                process = psutil.Process(value["pid"])
                if (recorded_process_matches(process, value) is True and process.is_running()
                        and process.status() not in (psutil.STATUS_ZOMBIE, psutil.STATUS_DEAD)):
                    return value
            except (KeyError, TypeError, ValueError, psutil.Error):
                continue
        return None

    def acquire(self) -> StorageOwner:
        if self._locks:
            raise RuntimeError("Storage ownership is not reentrant")
        if self.database.exists() and self.database.stat().st_nlink > 1:
            raise ValueError(
                "A hard-linked Runtime database is unsafe; use one canonical database path"
            )
        try:
            for path in self.lock_paths:
                path.parent.mkdir(parents=True, exist_ok=True)
                lock = FileLock(path, timeout=0, mode=0o600, thread_local=False)
                try:
                    lock.acquire()
                except Timeout as exc:
                    raise StorageOwnedError(path, _read_descriptor(Path(f"{path}.json"))) from exc
                self._locks.append(lock)
            descriptor = {
                "schema_version": 1,
                "owner_id": self.owner_id,
                "pid": os.getpid(),
                "process_started_at": psutil.Process().create_time(),
                "data_root": str(self.data_root),
                "database": str(self.database),
                "runtime_lock": str(self.runtime_lock) if self.runtime_lock else None,
                "version": runtime_version.get_runtime_version(),
                "variant": VARIANT.get("variant", "prod"),
                "api_version": runtime_version.RUNTIME_API_VERSION,
                "scope_user_id": self.scope_user_id,
                "executable_path": sys.executable,
                "port": self.port,
            }
            marker = process_start_marker(os.getpid())
            if marker is not None:
                descriptor["process_start_marker"] = marker
            # Reload's worker owns storage, but its verified parent must be
            # stopped too or it could immediately spawn another worker.
            record = _read_descriptor(self.runtime_lock) if self.runtime_lock else None
            if record and record.get("reload") is True:
                try:
                    supervisor = psutil.Process(record["pid"])
                    if (recorded_process_matches(supervisor, record) is True
                            and supervisor.pid in {p.pid for p in psutil.Process().parents()}):
                        descriptor["supervisor"] = {
                            key: record[key] for key in
                            ("pid", "process_started_at", "process_start_marker") if key in record
                        }
                except (KeyError, TypeError, psutil.Error):
                    pass
            # Credential publication precedes the public descriptor. Readers
            # accept it only for the same ownership generation and process.
            _publish(self.connection_path, {
                "owner_id": self.owner_id, "pid": descriptor["pid"],
                "process_started_at": descriptor["process_started_at"],
                "token": self.auth_token,
            })
            for path in self.descriptor_paths:
                _publish(path, descriptor)
            return self
        except BaseException:
            self.release()
            raise

    def release(self) -> None:
        if not self._locks:
            return
        try:
            for path in [*self.descriptor_paths, self.connection_path]:
                if (_read_descriptor(path) or {}).get("owner_id") == self.owner_id:
                    path.unlink(missing_ok=True)
        finally:
            for lock in reversed(self._locks):
                lock.release()
            self._locks.clear()

    def __enter__(self) -> StorageOwner:
        return self.acquire()

    def __exit__(self, *_exc: object) -> None:
        self.release()


def assert_no_legacy_writer(settings: RuntimeSettings) -> None:
    """Bridge known pre-lease daemons before any schema or history migration."""
    from local_runtime.cli.lock_records import _read_lock
    from local_runtime.cli.processes import _is_process_alive
    from local_runtime.cli.stopping import (
        _database_runtime_lock_paths,
        _runtime_lock_targets_database,
    )

    for path in _database_runtime_lock_paths(settings):
        if path.resolve() == settings.lock_path.resolve():
            continue
        recorded = _read_lock(path) or {}
        if recorded.get("storage_owner_protocol") == 1:
            # Cooperating launchers publish their instance lock before ASGI
            # acquires the storage lease. A simultaneous startup is not a
            # legacy writer: the OS lease chooses the sole winner.
            continue
        pid = recorded.get("pid")
        if (
            isinstance(pid, int)
            and pid != os.getpid()
            and _is_process_alive(pid)
            # Older shipped records have no database or scope. An unavailable
            # health endpoint leaves ownership unknown, not permission to write.
            and _runtime_lock_targets_database(path, settings) is not False
        ):
            raise StorageOwnedError(path, recorded)

    # Pre-lease stable releases have no descriptor at all. A missing launch
    # record must not admit a second writer, including direct serve callers.
    from local_runtime.runtime.legacy_discovery import (
        LegacyDiscoveryError,
        unrecorded_runtime_processes,
    )

    try:
        unrecorded = unrecorded_runtime_processes(settings)
    except LegacyDiscoveryError as exc:
        raise StorageOwnedError(settings.db_path, {"pid": exc.pid}) from exc
    if unrecorded:
        raise StorageOwnedError(settings.db_path, unrecorded[0])
