"""Database initialization — async SQLAlchemy engine with dev/prod behavior.

- **Prod mode** runs ``migrate_db`` (see ``db.upgrade``) before opening
  the engine. That's a real ``alembic upgrade head`` — fixes the silent
  ``create_all`` regression that previously meant migrations never ran
  on user machines despite the docstrings claiming they did.
- **Dev mode** uses ``create_all`` from the live ORM plus explicit additive
  updates in ``init_tables`` for existing dev databases. New nullable ORM
  columns need a corresponding dev update as well as an Alembic migration;
  ``create_all`` alone cannot update an existing table.

Auto-loop with bail-out
-----------------------
Migration failures fall into two camps:

* **Transient** — DB locked by another process, slow disk, NFS hiccup. These
  resolve themselves on retry. The auto-loop swallows up to
  :data:`MAX_MIGRATION_ATTEMPTS` failures with exponential backoff capped at
  60 s; while the loop is active the runtime serves ``/health`` (always 200)
  but ``/ready`` returns 503 with the ``not_ready`` code.
* **Terminal** — incompatible schema, corruption, or an Alembic-script bug.
  After the retry budget is exhausted, ``init_db`` raises and the lifespan
  handler sets ``startup_error.code = 'migration_failed_terminal'`` so
  ``/ready`` surfaces it. Desktop offers non-destructive repair and
  diagnostics actions; migration never recommends wiping the data directory.

The runtime never crashes during this and the desktop never deadlocks. A
manual Reset & restart remains available in Diagnostics as an explicit last
resort, separate from migration recovery.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING

import structlog
from filelock import FileLock, Timeout
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from tenacity import (
    AsyncRetrying,
    RetryError,
    retry_if_exception,
    stop_after_attempt,
    stop_after_delay,
    wait_exponential,
)

from local_runtime.persistence.sql.data_meta import assert_runtime_can_open_data, write_data_meta
from local_runtime.persistence.sql.migration_head import database_at_head
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
    mirror_data_meta,
)

if TYPE_CHECKING:
    from aiosqlite import Connection

logger = structlog.get_logger(__name__)

# Auto-loop bounds (see module docstring).
MAX_MIGRATION_ATTEMPTS = 10
MAX_MIGRATION_DURATION_SECONDS = 300


class MigrationFailedTerminalError(RuntimeError):
    """Raised when migrations exhaust the retry budget.

    Lifespan handler converts this into a structured ``startup_error`` with
    the ``migration_failed_terminal`` code so Desktop can surface safe repair
    and diagnostics actions.
    """

    def __init__(self, last_error: BaseException, attempts: int, elapsed_seconds: float) -> None:
        super().__init__(
            f"Migration failed after {attempts} attempts over {elapsed_seconds:.1f}s: "
            f"{type(last_error).__name__}: {last_error}"
        )
        self.last_error = last_error
        self.attempts = attempts
        self.elapsed_seconds = elapsed_seconds


async def init_db(
    db_path: Path,
    *,
    dev_mode: bool = False,
    before_migration: Callable[[], None] | None = None,
) -> tuple[AsyncEngine, async_sessionmaker[AsyncSession]]:
    """Initialize the database engine and session factory.

    In prod mode, runs ``migrate_db`` first (real alembic upgrade), then
    opens the engine. ``before_migration`` quiesces older runtimes only when
    Alembic head differs. In dev mode, opens the engine and applies
    ``create_all`` from the ORM.

    Returns:
        (engine, session_factory) tuple.
    """
    if dev_mode:
        assert_runtime_can_open_data(db_path)
        engine = await create_engine(db_path)
        await init_tables(engine)
        meta = await asyncio.to_thread(write_data_meta, db_path)
        await mirror_data_meta(engine, meta.model_dump())
        logger.info("Database initialized (dev mode, create_all)", path=str(db_path))
    else:
        # alembic's command API is sync. Run in a worker thread so we
        # don't block the event loop while migrations apply.
        lock_path = db_path.parent / ".migration.lock"

        def _locked_migrate() -> dict:
            with FileLock(str(lock_path), timeout=300):
                assert_runtime_can_open_data(db_path)
                # A current database needs no Alembic, which costs ~0.1 s CPU
                # to import on every start.
                if database_at_head(db_path):
                    return {"action": "upgrade_head", "db_path": str(db_path)}
                from local_runtime.persistence.sql.upgrade import migrate_db

                return migrate_db(db_path, before_migration=before_migration)

        result = await _migrate_with_auto_loop(_locked_migrate, db_path)
        logger.info("Database initialized (prod mode, alembic)",
                    path=str(db_path), **result)
        engine = await create_engine(db_path)
        meta = await asyncio.to_thread(write_data_meta, db_path)
        await mirror_data_meta(engine, meta.model_dump())

    session_factory = create_session_factory(engine)
    return engine, session_factory


# ---------------------------------------------------------------------------
# Migration auto-loop with bail-out
# ---------------------------------------------------------------------------
# Most prod-mode migration failures are transient (concurrent runtime holding
# the file lock, slow disk fsync). A bounded retry loop with exponential
# backoff swallows those quietly while giving up cleanly on terminal errors
# so Desktop can surface a blocking, non-destructive recovery issue.

# Errors we treat as transient. ``OSError`` covers EAGAIN / EBUSY / NFS
# hiccups; ``filelock.Timeout`` means another process held the migration lock
# for the timeout budget. Everything else (alembic ``CommandError``, schema
# mismatches) is terminal.
_TRANSIENT_EXCEPTIONS: tuple[type[BaseException], ...] = (OSError, Timeout)


def _is_transient_migration_error(exc: BaseException) -> bool:
    """Return True for failures worth retrying.

    Besides raw ``OSError``/``Timeout``, a ``MigrationPreservedError`` whose
    cause is a ``PermissionError`` is transient too: the canonical case is a
    stale daemon of a previous runtime version still holding cairnly.db open on
    Windows, which makes the candidate ``os.replace`` fail with WinError 5 or
    32. Other wrapped ``OSError`` failures (for example EMFILE) need operator
    action and must stay terminal instead of consuming the five-minute retry
    budget. The preservation-first migration left the source DB untouched, so
    retrying a sharing violation is safe and succeeds as soon as the stale
    daemon exits.
    """
    if isinstance(exc, _TRANSIENT_EXCEPTIONS):
        return True
    # Lazy import — upgrade.py pulls in alembic, which dev-mode hot paths
    # avoid loading. This predicate only runs on the prod migration path,
    # where migrate_db is already imported.
    from local_runtime.persistence.sql.upgrade import MigrationPreservedError

    return isinstance(exc, MigrationPreservedError) and isinstance(
        exc.cause, PermissionError
    )


async def _migrate_with_auto_loop(
    _locked_migrate: Callable[[], dict],
    db_path: Path,
) -> dict:
    """Run ``_locked_migrate()`` with bounded retries on transient errors.

    Returns the migration result dict on success. Raises
    :class:`MigrationFailedTerminalError` after the retry budget is exhausted
    or on the first non-transient failure. The lifespan handler in ``app.py``
    converts that into a structured ``startup_error`` so ``/ready`` returns
    503 with the ``migration_failed_terminal`` code.
    """
    started_at = time.monotonic()
    last_error: BaseException | None = None
    attempt = 0

    try:
        async for outcome in AsyncRetrying(
            stop=stop_after_attempt(MAX_MIGRATION_ATTEMPTS) | stop_after_delay(MAX_MIGRATION_DURATION_SECONDS),
            wait=wait_exponential(multiplier=2, min=2, max=60),
            retry=retry_if_exception(_is_transient_migration_error),
            reraise=False,
        ):
            with outcome:
                attempt += 1
                try:
                    return await asyncio.to_thread(_locked_migrate)
                except Exception as exc:
                    if _is_transient_migration_error(exc):
                        last_error = exc
                        elapsed = time.monotonic() - started_at
                        logger.warning(
                            "migrate_db: transient failure; will retry",
                            attempt=attempt,
                            elapsed_seconds=round(elapsed, 1),
                            error=f"{type(exc).__name__}: {exc}",
                        )
                        raise
                    # Terminal — don't retry.
                    elapsed = time.monotonic() - started_at
                    logger.error(
                        "migrate_db: terminal failure",
                        attempt=attempt,
                        elapsed_seconds=round(elapsed, 1),
                        error=f"{type(exc).__name__}: {exc}",
                        exc_info=True,
                    )
                    raise MigrationFailedTerminalError(exc, attempt, elapsed) from exc
    except RetryError:
        # Exhausted MAX_MIGRATION_ATTEMPTS or MAX_MIGRATION_DURATION_SECONDS.
        elapsed = time.monotonic() - started_at
        if last_error is None:  # pragma: no cover — defensive
            last_error = RuntimeError("retry exhausted with no captured error")
        logger.error(
            "migrate_db: retries exhausted",
            attempts=attempt,
            elapsed_seconds=round(elapsed, 1),
            last_error=f"{type(last_error).__name__}: {last_error}",
        )
        raise MigrationFailedTerminalError(last_error, attempt, elapsed) from last_error

    # AsyncRetrying always either returns from the body or raises RetryError;
    # control should never reach here, but keep mypy / linters happy.
    raise RuntimeError("Migration auto-loop exited without a result")


# ---------------------------------------------------------------------------
# open_db: raw aiosqlite connection for stores that haven't moved to
# SQLAlchemy yet. Callers are responsible for ensuring schema exists
# (call init_db() first; or, for paths that don't need migration, call
# init_tables() against a separate engine).
# ---------------------------------------------------------------------------

async def open_db(db_path: Path) -> Connection:
    """Open an aiosqlite connection at ``db_path`` with our standard pragmas.

    Schema bootstrap is the caller's responsibility — this function does
    not run alembic or create_all. Use ``init_db()`` for that.
    """
    import aiosqlite

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = await aiosqlite.connect(str(db_path))
    conn.row_factory = aiosqlite.Row
    for pragma in [
        "PRAGMA journal_mode = WAL",
        "PRAGMA synchronous = NORMAL",
        "PRAGMA busy_timeout = 5000",
        "PRAGMA cache_size = -64000",
        "PRAGMA foreign_keys = ON",
    ]:
        await conn.execute(pragma)
    return conn
