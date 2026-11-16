"""Async SQLAlchemy engine and session factory."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from local_runtime.persistence.sql.models import Base

if TYPE_CHECKING:
    from sqlalchemy.engine.interfaces import DBAPIConnection
    from sqlalchemy.pool import ConnectionPoolEntry


async def create_engine(db_path: Path) -> AsyncEngine:
    """Create an async SQLAlchemy engine for SQLite."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    url = f"sqlite+aiosqlite:///{db_path}"
    engine = create_async_engine(url, echo=False)

    # Apply SQLite pragmas on every raw connection
    @event.listens_for(engine.sync_engine, "connect")
    def _set_sqlite_pragmas(dbapi_conn: DBAPIConnection, _connection_record: ConnectionPoolEntry) -> None:
        cursor = dbapi_conn.cursor()
        cursor.execute("PRAGMA journal_mode = WAL")
        cursor.execute("PRAGMA synchronous = NORMAL")
        cursor.execute("PRAGMA busy_timeout = 5000")
        cursor.execute("PRAGMA cache_size = -64000")
        cursor.execute("PRAGMA foreign_keys = ON")
        cursor.close()

    return engine


def create_session_factory(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    """Create a session factory bound to the engine."""
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def init_tables(engine: AsyncEngine) -> None:
    """Create missing tables and apply additive dev-schema updates."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        bot_columns = await conn.execute(text("PRAGMA table_info(bot_turn)"))
        if "protocol_state" not in {row["name"] for row in bot_columns.mappings()}:
            await conn.execute(text("ALTER TABLE bot_turn ADD COLUMN protocol_state VARCHAR"))
        # create_all leaves existing tables unchanged. Older dev databases
        # need this nullable column before WorkspaceStore can read any row.
        workspace_columns = await conn.execute(text("PRAGMA table_info(workspace)"))
        if "worktree" not in {row["name"] for row in workspace_columns.mappings()}:
            await conn.execute(text("ALTER TABLE workspace ADD COLUMN worktree JSON"))
        columns = await conn.run_sync(
            lambda sync_conn: [
                row["name"]
                for row in sync_conn.exec_driver_sql("PRAGMA table_info(chat_segment)").mappings()
            ]
        )
        if "context_info" not in columns:
            await conn.execute(
                text(
                    "ALTER TABLE chat_segment "
                    "ADD COLUMN context_info JSON"
                )
            )
        if "is_active" not in columns:
            await conn.execute(
                text(
                    "ALTER TABLE chat_segment "
                    "ADD COLUMN is_active INTEGER"
                )
            )
        # Migration 0009's column: without it no scheduled task can be read
        # and the runtime never becomes ready on an existing dev database.
        task_columns = await conn.execute(text("PRAGMA table_info(scheduled_task)"))
        task_column_names = {row["name"] for row in task_columns.mappings()}
        if "source_chat_id" not in task_column_names:
            await conn.execute(text("ALTER TABLE scheduled_task ADD COLUMN source_chat_id VARCHAR"))
        # Migration 0015's columns, for the same reason and with worse
        # consequences: `SchedulerService.start()` reads every active task
        # outside its per-task guard, so a dev database missing these does not
        # merely lose its schedules -- the read raises and takes the whole
        # lifespan down with it. `worktree_enabled` is NOT NULL in the ORM, so
        # it is added with the default the migration gives it rather than as a
        # nullable column that would then disagree with the model.
        for column, ddl in (
            ("worktree_enabled", "worktree_enabled BOOLEAN NOT NULL DEFAULT 0"),
            ("worktree_branch", "worktree_branch VARCHAR"),
            ("worktree_base_ref", "worktree_base_ref VARCHAR"),
            ("worktree_workspace_id", "worktree_workspace_id VARCHAR"),
        ):
            if column not in task_column_names:
                await conn.execute(text(f"ALTER TABLE scheduled_task ADD COLUMN {ddl}"))
        # Migration 0012's column, read with every scheduled task likewise.
        if "chat_mode" not in task_column_names:
            await conn.execute(text(
                "ALTER TABLE scheduled_task ADD COLUMN chat_mode VARCHAR NOT NULL DEFAULT 'new'"
            ))
        await conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_scheduled_task_source_chat "
            "ON scheduled_task(source_chat_id)"
        ))
        # Function-based unique index can't be expressed in ORM
        await conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS workspace_root_key "
            "ON workspace(workspace_root, COALESCE(workspace_key, ''))"
        ))


async def mirror_data_meta(engine: AsyncEngine, meta: dict[str, object]) -> None:
    """Mirror sidecar data metadata into SQLite for diagnostics."""
    async with engine.begin() as conn:
        for key, value in meta.items():
            await conn.execute(
                text(
                    "INSERT INTO runtime_metadata(key, value, updated_at) "
                    "VALUES (:key, :value, CURRENT_TIMESTAMP) "
                    "ON CONFLICT(key) DO UPDATE SET "
                    "value = excluded.value, updated_at = excluded.updated_at"
                ),
                {"key": str(key), "value": str(value)},
            )
