"""Preservation-first Alembic database upgrades.

Production databases can predate Alembic because older runtimes created the
live ORM schema with ``Base.metadata.create_all``. Upgrades therefore support
two inputs:

* Alembic-tracked databases are upgraded to head.
* Compatible untracked ``create_all`` databases are stamped at the revision
  matching their observed schema and then upgraded normally.

Every existing database that needs migration is first copied with SQLite's
backup API. Alembic runs against a disposable candidate and that candidate is
atomically installed only after migration and ``PRAGMA quick_check`` succeed.
The original snapshot remains beside the database as a pre-migration backup.
An unknown or incompatible schema fails closed; startup may be blocked, but
the user's database is never deleted or partially migrated in place.
"""

from __future__ import annotations

import logging
import os
import shutil
import sqlite3
from collections.abc import Callable
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import sqlalchemy as sa
import sqlalchemy.exc
import structlog
from alembic import command as alembic_command
from alembic.config import Config
from alembic.script import ScriptDirectory

from local_runtime.persistence.files.atomic import (
    atomic_replace,
    unlink_with_retry,
)

logger = structlog.get_logger(__name__)

_BASE_SCHEMA_COLUMNS: dict[str, set[str]] = {
    "auth_token": {"id", "provider", "data", "created_at", "updated_at"},
    "runtime_metadata": {"key", "value", "updated_at"},
    "workspace": {
        "id",
        "workspace_root",
        "workspace_key",
        "cwd",
        "client_context",
        "mcp_config_path",
        "created_at",
        "updated_at",
        "last_accessed_at",
    },
    "chat": {
        "id",
        "user_id",
        "workspace_id",
        "title",
        "status",
        "is_pinned",
        "metadata",
        "extra",
        "created_at",
        "updated_at",
    },
    "chat_segment": {
        "chat_id",
        "seq",
        "path",
        "first_line_kind",
        "created_at",
    },
}


class MigrationPreservedError(RuntimeError):
    """A migration failed without replacing or mutating the source database."""

    def __init__(
        self,
        db_path: Path,
        cause: BaseException,
        *,
        backup_path: Path | None = None,
        cleanup_errors: tuple[BaseException, ...] = (),
    ) -> None:
        backup_note = f" Consistent backup: {backup_path}." if backup_path else ""
        cleanup_note = ""
        if cleanup_errors:
            cleanup_note = " Cleanup also failed: " + "; ".join(
                f"{type(error).__name__}: {error}" for error in cleanup_errors
            )
        super().__init__(
            f"Database migration failed; original database preserved at {db_path}."
            f"{backup_note} {type(cause).__name__}: {cause}.{cleanup_note}"
        )
        self.db_path = db_path
        self.backup_path = backup_path
        self.cause = cause
        self.cleanup_errors = cleanup_errors


def _migrations_dir() -> Path:
    """Return the absolute path to the migrations directory."""
    return Path(__file__).resolve().parent / "migrations"


def _build_alembic_config(db_path: Path) -> Config:
    """Construct an Alembic config programmatically for ``db_path``."""
    cfg = Config()
    cfg.set_main_option("script_location", str(_migrations_dir()))
    cfg.set_main_option("sqlalchemy.url", f"sqlite+aiosqlite:///{db_path}")
    return cfg


def _current_revision(db_path: Path) -> str | None:
    """Return the populated Alembic revision, if this is a tracked database."""
    if not db_path.exists():
        return None
    engine = sa.create_engine(f"sqlite:///{db_path}")
    try:
        inspector = sa.inspect(engine)
        if "alembic_version" not in inspector.get_table_names():
            return None
        with engine.connect() as conn:
            row = conn.execute(sa.text("SELECT version_num FROM alembic_version")).fetchone()
            return str(row[0]) if row is not None and row[0] else None
    finally:
        engine.dispose()


def _is_recoverable_sqlite_schema_drift(exc: BaseException) -> bool:
    """Return true for a duplicate-column error caused by pre-release drift."""
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        message = str(current).lower()
        if "duplicate column name" in message:
            return isinstance(current, sqlite3.OperationalError) or (
                "sqlite" in type(current).__module__.lower()
                or isinstance(current, sa.exc.OperationalError)
            )
        current = current.__cause__ or current.__context__
    return False


def _is_recoverable_unknown_alembic_revision(exc: BaseException) -> bool:
    """Return true when a database is stamped with a removed revision."""
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if "can't locate revision identified by" in str(current).lower():
            return True
        current = current.__cause__ or current.__context__
    return False


def _backup_paths(db_path: Path) -> tuple[Path, Path]:
    token = uuid4().hex[:8]
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backup_path = db_path.with_name(f"{db_path.name}.pre-migration-{timestamp}-{token}.bak")
    # Migrations are serialized by init_db's migration lock, so reuse one
    # candidate name. A failed Windows cleanup can then leave at most one
    # candidate instead of one unique temp file per retry or restart.
    candidate_path = db_path.with_name(f".{db_path.name}.migration.tmp")
    return backup_path, candidate_path


def _sqlite_backup(source_path: Path, destination_path: Path) -> None:
    """Create a WAL-consistent SQLite snapshot at ``destination_path``."""
    source_uri = f"{source_path.resolve().as_uri()}?mode=ro"
    # NB: sqlite3's connection context manager commits but does NOT close.
    # A lingering handle makes the later os.replace fail on Windows
    # (WinError 32), so every connection here is explicitly closed.
    with closing(sqlite3.connect(source_uri, uri=True)) as source:
        with closing(sqlite3.connect(destination_path)) as destination:
            with source, destination:
                source.backup(destination)
                quick_check = destination.execute("PRAGMA quick_check").fetchone()
                if quick_check != ("ok",):
                    raise RuntimeError(f"SQLite backup quick_check failed: {quick_check}")
    os.chmod(destination_path, source_path.stat().st_mode & 0o777)


def _restore_candidate(backup_path: Path, candidate_path: Path) -> None:
    _remove_candidate(candidate_path)
    shutil.copy2(backup_path, candidate_path)


def _remove_candidate(candidate_path: Path) -> None:
    unlink_with_retry(candidate_path, missing_ok=True)
    for suffix in ("-wal", "-shm", "-journal"):
        unlink_with_retry(
            candidate_path.with_name(candidate_path.name + suffix),
            missing_ok=True,
        )


def _schema_columns(db_path: Path) -> dict[str, set[str]]:
    engine = sa.create_engine(f"sqlite:///{db_path}")
    try:
        inspector = sa.inspect(engine)
        return {
            table: {str(column["name"]) for column in inspector.get_columns(table)}
            for table in inspector.get_table_names()
            if not table.startswith("sqlite_")
        }
    finally:
        engine.dispose()


def _infer_legacy_revision(db_path: Path) -> str | None:
    """Infer the safe Alembic adoption point for a create_all-shaped DB.

    Returns ``None`` for an empty database. Raises for incomplete or unknown
    schemas; extra tables and columns are allowed so older feature data is not
    discarded merely because it is no longer owned by the current ORM.
    """
    schema = _schema_columns(db_path)
    application_tables = set(schema) - {"alembic_version"}
    if not application_tables:
        return None

    missing_tables = sorted(set(_BASE_SCHEMA_COLUMNS) - application_tables)
    if missing_tables:
        raise RuntimeError(
            "Cannot safely adopt untracked database; missing base tables: "
            + ", ".join(missing_tables)
        )

    for table, expected_columns in _BASE_SCHEMA_COLUMNS.items():
        missing_columns = sorted(expected_columns - schema[table])
        if missing_columns:
            raise RuntimeError(
                f"Cannot safely adopt untracked database; {table} is missing columns: "
                + ", ".join(missing_columns)
            )

    segment_columns = schema["chat_segment"]
    has_context_info = "context_info" in segment_columns
    has_is_active = "is_active" in segment_columns
    if has_context_info != has_is_active:
        raise RuntimeError(
            "Cannot safely adopt untracked database; chat_segment has a partial 0002 schema"
        )

    if "prompt_queue" in application_tables and not has_context_info:
        raise RuntimeError(
            "Cannot safely adopt untracked database; prompt_queue exists without "
            "the 0002 chat_segment schema"
        )

    return "0002" if has_context_info else "0001"


def _ensure_base_indexes(db_path: Path) -> None:
    """Reconcile indexes created outside Alembic by legacy ``create_all``."""
    with closing(sqlite3.connect(db_path)) as conn, conn:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS workspace_root_key "
            "ON workspace(workspace_root, COALESCE(workspace_key, ''))"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chat_user_updated ON chat(user_id, updated_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chat_workspace ON chat(workspace_id, updated_at)"
        )


def _adopt_legacy_schema(db_path: Path) -> str | None:
    """Stamp a compatible untracked schema and return its inferred revision."""
    revision = _infer_legacy_revision(db_path)
    cfg = _build_alembic_config(db_path)
    if revision is None:
        alembic_command.upgrade(cfg, "head")
        return None

    _ensure_base_indexes(db_path)
    with closing(sqlite3.connect(db_path)) as conn, conn:
        conn.execute("DROP TABLE IF EXISTS alembic_version")
    alembic_command.stamp(cfg, revision)
    alembic_command.upgrade(cfg, "head")
    return revision


def _validate_candidate(db_path: Path, expected_head: str) -> None:
    with closing(sqlite3.connect(db_path)) as conn:
        quick_check = conn.execute("PRAGMA quick_check").fetchone()
        if quick_check != ("ok",):
            raise RuntimeError(f"SQLite quick_check failed: {quick_check}")
        row = conn.execute("SELECT version_num FROM alembic_version").fetchone()
        if row != (expected_head,):
            raise RuntimeError(
                f"Migration ended at revision {row[0] if row else None}, expected {expected_head}"
            )


def _install_candidate(candidate_path: Path, db_path: Path) -> None:
    """Atomically install a validated candidate and remove stale sidecars.

    ``atomic_replace`` retries the rename: on Windows, AV scan-on-close or a
    DB worker thread that hasn't fully exited yet can hold a non-share-delete
    handle on either file for a few milliseconds (WinError 5/32).
    """
    atomic_replace(candidate_path, db_path)
    for suffix in ("-wal", "-shm", "-journal"):
        unlink_with_retry(db_path.with_name(db_path.name + suffix), missing_ok=True)


def migrate_db(
    db_path: Path,
    *,
    before_migration: Callable[[], None] | None = None,
) -> dict:
    """Reconcile ``db_path`` with Alembic head without risking user data."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    logging.getLogger("alembic").setLevel(logging.WARNING)

    cfg = _build_alembic_config(db_path)
    expected_head = ScriptDirectory.from_config(cfg).get_current_head()
    if expected_head is None:  # pragma: no cover - migration tree invariant
        raise RuntimeError("Alembic migration tree has no head revision")

    if not db_path.exists():
        logger.info(
            "migrate_db: no DB on disk; creating from alembic head",
            db_path=str(db_path),
        )
        alembic_command.upgrade(cfg, "head")
        _validate_candidate(db_path, expected_head)
        return {"action": "fresh", "db_path": str(db_path)}

    current_revision = _current_revision(db_path)
    if current_revision == expected_head:
        return {"action": "upgrade_head", "db_path": str(db_path)}

    # A version change alone is not a migration signal. Quiesce older
    # runtimes only when this database actually needs to change.
    if before_migration is not None:
        before_migration()

    backup_path, candidate_path = _backup_paths(db_path)
    backup_completed = False
    try:
        _sqlite_backup(db_path, backup_path)
        backup_completed = True
        _restore_candidate(backup_path, candidate_path)

        action = "upgrade_head"
        if current_revision is None:
            logger.info(
                "migrate_db: adopting compatible untracked database",
                db_path=str(db_path),
            )
            _adopt_legacy_schema(candidate_path)
            action = "adopted_legacy"
        else:
            logger.info(
                "migrate_db: upgrading alembic-tracked database on candidate",
                db_path=str(db_path),
                current_revision=current_revision,
            )
            try:
                alembic_command.upgrade(_build_alembic_config(candidate_path), "head")
            except Exception as exc:
                if not (
                    _is_recoverable_sqlite_schema_drift(exc)
                    or _is_recoverable_unknown_alembic_revision(exc)
                ):
                    raise

                _restore_candidate(backup_path, candidate_path)
                _adopt_legacy_schema(candidate_path)
                action = (
                    "adopted_schema_drift"
                    if _is_recoverable_sqlite_schema_drift(exc)
                    else "adopted_unknown_revision"
                )

        _validate_candidate(candidate_path, expected_head)
        _install_candidate(candidate_path, db_path)
        logger.info(
            "migrate_db: preservation-first migration complete",
            db_path=str(db_path),
            backup_path=str(backup_path),
            action=action,
        )
        return {
            "action": action,
            "db_path": str(db_path),
            "backup_path": str(backup_path),
        }
    except Exception as exc:
        cleanup_errors: list[BaseException] = []
        try:
            _remove_candidate(candidate_path)
        except Exception as cleanup_exc:
            cleanup_errors.append(cleanup_exc)
            logger.warning(
                "migrate_db: could not remove failed migration candidate",
                candidate_path=str(candidate_path),
                error=f"{type(cleanup_exc).__name__}: {cleanup_exc}",
            )
        if not backup_completed:
            try:
                unlink_with_retry(backup_path, missing_ok=True)
            except Exception as cleanup_exc:
                cleanup_errors.append(cleanup_exc)
                logger.warning(
                    "migrate_db: could not remove incomplete migration backup",
                    backup_path=str(backup_path),
                    error=f"{type(cleanup_exc).__name__}: {cleanup_exc}",
                )
        if isinstance(exc, MigrationPreservedError):
            raise
        raise MigrationPreservedError(
            db_path,
            exc,
            backup_path=backup_path if backup_completed else None,
            cleanup_errors=tuple(cleanup_errors),
        ) from exc
