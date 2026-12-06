"""Explicit last-resort database rebuild from durable chat files.

This path is deliberately separate from automatic migration. It requires an
affirmative confirmation, preserves the existing database first, constructs a
fresh Alembic-head candidate, and only then installs that candidate. JSONL chat
bodies and ``meta.json`` files are recovered through the same validating
recovery service used by Settings.

SQLite-only state such as auth tokens, custom provider credentials, queued
prompts, pins, and archive markers is retained in the preserved database but
is not copied into the rebuilt database.
"""

from __future__ import annotations

import asyncio
import ctypes
import os
import shutil
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import structlog
from pydantic import BaseModel

from local_runtime.persistence.chat.recovery import (
    ChatHistoryRecovery,
    RecoveryWorkspace,
)
from local_runtime.persistence.files.atomic import unlink_with_retry
from local_runtime.persistence.sql.session import create_engine, create_session_factory
from local_runtime.persistence.sql.upgrade import (
    _install_candidate,
    _remove_candidate,
    _sqlite_backup,
    migrate_db,
)

logger = structlog.get_logger(__name__)


class DatabaseRebuildConfirmationError(ValueError):
    """Raised when the caller did not affirm the destructive rebuild boundary."""


class DatabaseFilesInUseError(RuntimeError):
    """Raised before rebuild when Windows still denies delete/replace access."""


class DatabaseRebuildResult(BaseModel):
    preserved_database_path: str | None
    recovered_workspace_count: int
    recovered_chat_count: int
    recovered_segment_count: int
    skipped_chat_count: int
    chat_recovery_deferred: bool


class DatabaseRebuildRequest(BaseModel):
    owner_user_id: str | None = None
    workspaces: list[RecoveryWorkspace]


def _candidate_path(db_path: Path) -> Path:
    return db_path.with_name(f".{db_path.name}.rebuild.tmp")


def _preserved_path(db_path: Path) -> Path:
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    token = uuid4().hex[:8]
    return db_path.with_name(f"{db_path.name}.pre-rebuild-{timestamp}-{token}.bak")


def _probe_windows_delete_share(path: Path) -> None:
    """Open ``path`` with DELETE access to prove it can be replaced.

    SQLite and Python close their own handles before the rebuild reaches this
    point. On Windows, however, another process may have opened the file
    without ``FILE_SHARE_DELETE``. ``CreateFileW`` then fails with sharing
    violation/access denied, exactly as a later ``MoveFileEx`` would, while
    leaving the database untouched.
    """
    assert sys.platform == "win32"  # its only caller checks

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create_file = kernel32.CreateFileW
    create_file.argtypes = [
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
    ]
    create_file.restype = ctypes.c_void_p
    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [ctypes.c_void_p]
    close_handle.restype = ctypes.c_int

    delete_access = 0x00010000
    share_read_write_delete = 0x00000001 | 0x00000002 | 0x00000004
    open_existing = 3
    file_attribute_normal = 0x00000080
    invalid_handle_value = ctypes.c_void_p(-1).value
    handle = create_file(
        str(path),
        delete_access,
        share_read_write_delete,
        None,
        open_existing,
        file_attribute_normal,
        None,
    )
    if handle == invalid_handle_value:
        error_code = ctypes.get_last_error()
        raise PermissionError(error_code, os.strerror(error_code), str(path))
    close_handle(handle)


def _assert_database_files_replaceable(
    db_path: Path,
    *,
    attempts: int = 10,
) -> None:
    """Fail without mutation if Windows still has a persistent DB file lock."""

    if sys.platform != "win32":
        return

    paths = [
        db_path,
        *(db_path.with_name(db_path.name + suffix) for suffix in ("-wal", "-shm", "-journal")),
    ]
    for path in paths:
        if not path.exists():
            continue
        delay = 0.01
        for attempt in range(attempts):
            try:
                _probe_windows_delete_share(path)
                break
            except PermissionError as exc:
                if attempt == attempts - 1:
                    raise DatabaseFilesInUseError(
                        f"Windows still has {path.name} open. Close every Cairnly window "
                        "and any backup/sync tool using the Cairnly data folder, then retry."
                    ) from exc
                time.sleep(delay)
                delay = min(delay * 2, 0.5)


def _preserve_existing_database(db_path: Path) -> Path | None:
    """Preserve a consistent snapshot, falling back to a raw recovery bundle.

    SQLite backup is preferred because it folds WAL state into one validated
    file. If the source is corrupt enough that SQLite cannot back it up, retain
    the raw database and sidecars instead so manual salvage remains possible.
    No live file is removed or replaced here.
    """

    if not db_path.exists():
        return None

    preserved = _preserved_path(db_path)
    try:
        _sqlite_backup(db_path, preserved)
        return preserved
    except Exception as backup_error:
        unlink_with_retry(preserved, missing_ok=True)
        raw = preserved.with_name(preserved.name + ".raw")
        try:
            shutil.copy2(db_path, raw)
            for suffix in ("-wal", "-shm", "-journal"):
                sidecar = db_path.with_name(db_path.name + suffix)
                if sidecar.exists():
                    shutil.copy2(sidecar, raw.with_name(raw.name + suffix))
        except Exception:
            unlink_with_retry(raw, missing_ok=True)
            raise
        logger.warning(
            "database rebuild preserved a raw snapshot because SQLite backup failed",
            db_path=str(db_path),
            preserved_path=str(raw),
            backup_error=f"{type(backup_error).__name__}: {backup_error}",
        )
        return raw


async def rebuild_database_from_chat_files(
    *,
    data_root: Path,
    db_path: Path,
    owner_user_id: str | None,
    workspaces: list[RecoveryWorkspace],
    confirmed: bool,
) -> DatabaseRebuildResult:
    """Preserve ``db_path`` and replace it with a validated fresh database.

    ``confirmed`` must come from the user-facing confirmation boundary. An
    absent owner identity does not guess ownership: the fresh database is still
    installed, while chat files remain untouched for authenticated recovery.
    """

    if not confirmed:
        raise DatabaseRebuildConfirmationError(
            "Database rebuild requires explicit user confirmation."
        )

    from local_runtime.runtime.ownership import StorageOwner

    with StorageOwner(data_root=data_root, database=db_path):
        return await _rebuild_owned_database(
            data_root=data_root, db_path=db_path,
            owner_user_id=owner_user_id, workspaces=workspaces,
        )


async def _rebuild_owned_database(
    *,
    data_root: Path,
    db_path: Path,
    owner_user_id: str | None,
    workspaces: list[RecoveryWorkspace],
) -> DatabaseRebuildResult:
    data_root.mkdir(parents=True, exist_ok=True)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(_assert_database_files_replaceable, db_path)
    candidate = _candidate_path(db_path)
    await asyncio.to_thread(_remove_candidate, candidate)
    preserved = await asyncio.to_thread(_preserve_existing_database, db_path)

    recovered_workspaces = 0
    recovered_chats = 0
    recovered_segments = 0
    skipped_chats = 0
    recovery_deferred = False
    try:
        await asyncio.to_thread(migrate_db, candidate)
        engine = await create_engine(candidate)
        try:
            session_factory = create_session_factory(engine)
            recovery = ChatHistoryRecovery(
                data_root=data_root,
                db_path=candidate,
                session_factory=session_factory,
            )
            normalized_owner = owner_user_id.strip() if owner_user_id else ""
            if normalized_owner:
                result = await recovery.recover(
                    user_id=normalized_owner,
                    workspaces=workspaces,
                    backup_before_write=False,
                )
                recovered_workspaces = result.recovered_workspace_count
                recovered_chats = result.recovered_chat_count
                recovered_segments = result.recovered_segment_count
                skipped_chats = result.skipped_chat_count
            else:
                status = await recovery.status(workspaces=workspaces or None)
                recovery_deferred = status.filesystem_chat_count > 0
        finally:
            await engine.dispose()

        await asyncio.to_thread(_install_candidate, candidate, db_path)
    except Exception:
        try:
            await asyncio.to_thread(_remove_candidate, candidate)
        except Exception as cleanup_error:
            logger.warning(
                "database rebuild candidate cleanup failed",
                candidate_path=str(candidate),
                error=f"{type(cleanup_error).__name__}: {cleanup_error}",
            )
        raise

    logger.warning(
        "database rebuilt from durable chat files after explicit confirmation",
        db_path=str(db_path),
        preserved_database_path=str(preserved) if preserved else None,
        recovered_workspace_count=recovered_workspaces,
        recovered_chat_count=recovered_chats,
        recovered_segment_count=recovered_segments,
        skipped_chat_count=skipped_chats,
        chat_recovery_deferred=recovery_deferred,
    )
    return DatabaseRebuildResult(
        preserved_database_path=str(preserved) if preserved else None,
        recovered_workspace_count=recovered_workspaces,
        recovered_chat_count=recovered_chats,
        recovered_segment_count=recovered_segments,
        skipped_chat_count=skipped_chats,
        chat_recovery_deferred=recovery_deferred,
    )


__all__ = [
    "DatabaseFilesInUseError",
    "DatabaseRebuildConfirmationError",
    "DatabaseRebuildRequest",
    "DatabaseRebuildResult",
    "rebuild_database_from_chat_files",
]
