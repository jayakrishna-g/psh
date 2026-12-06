"""Tests for SQLite database engine.

Open sqlite3 connections through ``_connect()`` (never bare
``sqlite3.connect``): sqlite3's context manager commits but does NOT close,
and a lingering handle on the database blocks migrate_db's ``os.replace`` on
Windows (WinError 5/32 — SQLite opens files without FILE_SHARE_DELETE),
failing the adoption-path tests.
"""

from __future__ import annotations

import asyncio
import errno
import os
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from filelock import Timeout
from local_runtime.bots.store import SqliteBotConversationStore
from local_runtime.persistence.sql import engine as db_engine
from local_runtime.persistence.sql.engine import init_db, open_db
from local_runtime.persistence.sql.migration_head import script_head_revision
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.persistence.sql.upgrade import migrate_db
from local_runtime.persistence.sql.workspace_store import WorkspaceStore

#: Where a migrated database should land, read from the migration scripts.
#: These tests mean "brought up to head"; they pinned the literal "0008", so
#: every new migration broke all of them at once without anything being wrong.
HEAD = script_head_revision()


def test_migration_scripts_have_a_single_head() -> None:
    # None means no single head -- two scripts claiming one parent, the
    # revision collision that has silently stamped databases before. Said
    # here by name rather than as five migration tests comparing to None.
    assert HEAD is not None


def _connect(path: Path) -> closing[sqlite3.Connection]:
    """A sqlite3 connection that actually closes (see module docstring)."""
    return closing(sqlite3.connect(path))


class TestDatabaseEngine:
    @pytest.mark.asyncio
    async def test_dev_init_preserves_bot_history_when_adding_a2a_state(
        self, tmp_path: Path,
    ) -> None:
        db_path = tmp_path / "bots.db"
        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            await SqliteBotConversationStore(sessions).begin(
                "alice", "iron", "binding", "request", "Keep my question", "owner",
            )
        finally:
            await engine.dispose()
        with _connect(db_path) as conn, conn:
            conn.execute("ALTER TABLE bot_turn DROP COLUMN protocol_state")

        # Existing dev databases bypass Alembic. Repeated startup must add
        # the nullable task state without rebuilding or discarding history.
        for _ in range(2):
            engine, sessions = await init_db(db_path, dev_mode=True)
            try:
                history = await SqliteBotConversationStore(sessions).history(
                    "alice", "iron", "binding",
                )
                assert len(history) == 1
                assert history[0].user_text == "Keep my question"
                assert history[0].protocol_state is None
            finally:
                await engine.dispose()

    @pytest.mark.asyncio
    async def test_init_db_creates_tables(self, tmp_path: Path) -> None:
        # Schema bootstrap is init_db's job; open_db is just a raw conn.
        engine, _ = await init_db(tmp_path / "test.db", dev_mode=True)
        await engine.dispose()
        db = await open_db(tmp_path / "test.db")
        async with db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ) as cursor:
            tables = await cursor.fetchall()
        table_names = [t["name"] for t in tables]
        assert "workspace" in table_names
        assert "chat" in table_names
        assert "chat_segment" in table_names
        assert "prompt_queue" in table_names
        assert "daily_brief_settings" in table_names
        assert "daily_brief_artifact" in table_names
        assert "auth_token" in table_names
        await db.close()

    @pytest.mark.asyncio
    async def test_dev_init_upgrades_existing_workspace_without_losing_data(
        self, tmp_path: Path,
    ) -> None:
        db_path = tmp_path / "test.db"
        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            workspace = await WorkspaceStore(sessions).upsert(
                str(tmp_path), client_context={"editor": "desktop"},
            )
        finally:
            await engine.dispose()

        # Reproduce a dev database created before Runtime owned worktrees:
        # all tables exist, but create_all cannot add the new ORM column.
        with _connect(db_path) as conn, conn:
            conn.execute("ALTER TABLE workspace DROP COLUMN worktree")
            conn.execute(
                "INSERT INTO chat ("
                "id, user_id, workspace_id, title, status, is_pinned, metadata, "
                "extra, created_at, updated_at"
                ") VALUES ('existing-chat', 'user', ?, 'Keep this chat', 'active', "
                "0, '{}', '{}', 'now', 'now')",
                (workspace.id,),
            )

        metadata = {"branch": "feature", "path": str(tmp_path)}
        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            store = WorkspaceStore(sessions)
            restored = await store.get(workspace.id)
            assert restored.workspace_root == workspace.workspace_root
            assert restored.client_context == {"editor": "desktop"}
            assert restored.worktree is None
            await store.set_worktree(workspace.id, metadata)
        finally:
            await engine.dispose()

        # Repeated startup must preserve existing worktree metadata too.
        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            assert (await WorkspaceStore(sessions).get(workspace.id)).worktree == metadata
        finally:
            await engine.dispose()
        with _connect(db_path) as conn:
            assert conn.execute(
                "SELECT title FROM chat WHERE id = 'existing-chat'"
            ).fetchone() == ("Keep this chat",)
            assert conn.execute("SELECT count(*) FROM workspace").fetchone() == (1,)

    @pytest.mark.asyncio
    async def test_dev_init_adds_scheduled_task_source_chat_to_an_existing_database(
        self, tmp_path: Path,
    ) -> None:
        db_path = tmp_path / "test.db"
        engine, _ = await init_db(db_path, dev_mode=True)
        await engine.dispose()
        # A dev database from before migration 0009: create_all alone cannot
        # add the column, and reading any scheduled task then fails.
        with _connect(db_path) as conn, conn:
            conn.execute("DROP INDEX IF EXISTS idx_scheduled_task_source_chat")
            conn.execute("ALTER TABLE scheduled_task DROP COLUMN source_chat_id")

        engine, _ = await init_db(db_path, dev_mode=True)
        await engine.dispose()
        with _connect(db_path) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(scheduled_task)")}
            indexes = {row[1] for row in conn.execute("PRAGMA index_list(scheduled_task)")}
        assert "source_chat_id" in columns
        assert "idx_scheduled_task_source_chat" in indexes

    @pytest.mark.asyncio
    async def test_dev_init_adds_scheduled_task_worktree_columns_to_an_existing_database(
        self, tmp_path: Path,
    ) -> None:
        """Migration 0015's columns, which only prod mode would have added.

        Worse than losing the setting: ``SchedulerService.start()`` reads every
        active task outside its per-task guard, so the missing column raises
        there and the runtime's whole lifespan fails -- a dev database from
        before this branch would not start at all.
        """
        db_path = tmp_path / "test.db"
        engine, _ = await init_db(db_path, dev_mode=True)
        await engine.dispose()
        worktree_columns = (
            "worktree_enabled",
            "worktree_branch",
            "worktree_base_ref",
            "worktree_workspace_id",
        )
        # A dev database from before migration 0015.
        with _connect(db_path) as conn, conn:
            conn.execute("DROP INDEX IF EXISTS idx_scheduled_task_worktree_workspace")
            for column in worktree_columns:
                conn.execute(f"ALTER TABLE scheduled_task DROP COLUMN {column}")

        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            # The read that aborts startup when a column is missing.
            assert await SchedulerTaskStore(sessions).list_active() == []
        finally:
            await engine.dispose()

        with _connect(db_path) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(scheduled_task)")}
            enabled = next(
                row for row in conn.execute("PRAGMA table_info(scheduled_task)")
                if row[1] == "worktree_enabled"
            )
        for column in worktree_columns:
            assert column in columns
        # NOT NULL with a default, matching the ORM and the migration: a
        # nullable column here would disagree with the model it is standing in
        # for, and an existing row would read back None for a bool.
        assert enabled[3] == 1, "worktree_enabled must be NOT NULL"
        assert enabled[4] == "0", "worktree_enabled needs its default"

    @pytest.mark.asyncio
    async def test_dev_init_adds_scheduled_task_chat_mode_to_an_existing_database(
        self, tmp_path: Path,
    ) -> None:
        db_path = tmp_path / "test.db"
        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            workspace = await WorkspaceStore(sessions).upsert(str(tmp_path / "project"), cwd=str(tmp_path))
            task = await SchedulerTaskStore(sessions).create(
                workspace_id=workspace.id, title="Daily", prompt="Summarize",
                schedule_type="interval", interval_seconds=3600, status="active",
            )
        finally:
            await engine.dispose()
        # A dev database from before migration 0012, with a task in it.
        with _connect(db_path) as conn, conn:
            conn.execute("ALTER TABLE scheduled_task DROP COLUMN chat_mode")

        engine, sessions = await init_db(db_path, dev_mode=True)
        try:
            tasks = await SchedulerTaskStore(sessions).list_active()
        finally:
            await engine.dispose()
        assert [(item.id, item.chat_mode) for item in tasks] == [(task.id, "new")]

    @pytest.mark.asyncio
    async def test_wal_mode(self, tmp_path: Path) -> None:
        db = await open_db(tmp_path / "test.db")
        async with db.execute("PRAGMA journal_mode") as cursor:
            mode = (await cursor.fetchone())[0]
        assert mode == "wal"
        await db.close()

    @pytest.mark.asyncio
    async def test_foreign_keys_enabled(self, tmp_path: Path) -> None:
        db = await open_db(tmp_path / "test.db")
        async with db.execute("PRAGMA foreign_keys") as cursor:
            fk = (await cursor.fetchone())[0]
        assert fk == 1
        await db.close()

    @pytest.mark.asyncio
    async def test_creates_parent_directory(self, tmp_path: Path) -> None:
        nested = tmp_path / "a" / "b" / "test.db"
        db = await open_db(nested)
        assert nested.exists()
        await db.close()

    @pytest.mark.asyncio
    async def test_prod_init_preserves_pre_release_prompt_queue_schema_drift(
        self,
        tmp_path: Path,
    ) -> None:
        db_path = tmp_path / "test.db"
        await asyncio.to_thread(migrate_db, db_path)

        with _connect(db_path) as conn, conn:
            conn.execute(
                "INSERT INTO chat ("
                "id, user_id, workspace_id, title, status, is_pinned, metadata, "
                "extra, created_at, updated_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "chat-before-upgrade",
                    "user-before-upgrade",
                    None,
                    "Keep me",
                    "active",
                    0,
                    "{}",
                    "{}",
                    "2026-08-03T00:00:00+00:00",
                    "2026-08-03T00:00:00+00:00",
                ),
            )
            conn.execute(
                "INSERT INTO prompt_queue ("
                "id, chat_id, sequence, payload, state, claimed_at, stream_id, created_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "queued-before-upgrade",
                    "chat-before-upgrade",
                    1,
                    '{"prompt":"Keep this too"}',
                    "queued",
                    None,
                    None,
                    "2026-08-03T00:00:00+00:00",
                ),
            )
            # A pre-release Beta created prompt_queue through create_all while
            # leaving the tracked database at the previous Alembic revision.
            conn.execute("UPDATE alembic_version SET version_num = '0002'")

        engine, _ = await init_db(db_path, dev_mode=False)
        await engine.dispose()

        with _connect(db_path) as conn, conn:
            version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
            chat = conn.execute(
                "SELECT title FROM chat WHERE id = 'chat-before-upgrade'"
            ).fetchone()
            queued = conn.execute(
                "SELECT payload FROM prompt_queue WHERE id = 'queued-before-upgrade'"
            ).fetchone()

        assert version == HEAD
        assert chat == ("Keep me",)
        assert queued == ('{"prompt":"Keep this too"}',)


def test_migrate_db_does_not_prepare_handover_when_already_at_head(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)
    handovers: list[str] = []

    result = migrate_db(
        db_path,
        before_migration=lambda: handovers.append("called"),
    )

    assert result["action"] == "upgrade_head"
    assert handovers == []


def test_migrate_db_prepares_handover_only_after_revision_mismatch(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)
    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")

    observed_revisions: list[str] = []

    def before_migration() -> None:
        with _connect(db_path) as conn:
            revision = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
        observed_revisions.append(revision)

    result = migrate_db(db_path, before_migration=before_migration)

    assert result["action"] == "upgrade_head"
    assert observed_revisions == ["0002"]


@pytest.mark.asyncio
async def test_prod_init_forwards_migration_handover(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    await asyncio.to_thread(migrate_db, db_path)
    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")
    handovers: list[str] = []

    engine, _ = await init_db(
        db_path,
        dev_mode=False,
        before_migration=lambda: handovers.append("called"),
    )
    await engine.dispose()

    assert handovers == ["called"]


def test_migrate_db_preserves_tracked_db_with_duplicate_column_drift(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"

    with _connect(db_path) as conn, conn:
        conn.execute("CREATE TABLE alembic_version (version_num VARCHAR NOT NULL)")
        conn.execute("INSERT INTO alembic_version(version_num) VALUES ('0001')")
        conn.execute(
            "CREATE TABLE chat_segment ("
            "chat_id VARCHAR NOT NULL, "
            "seq INTEGER NOT NULL, "
            "path VARCHAR NOT NULL, "
            "first_line_kind VARCHAR NOT NULL, "
            "context_info JSON, "
            "created_at VARCHAR NOT NULL, "
            "PRIMARY KEY (chat_id, seq)"
            ")"
        )
        conn.execute(
            "INSERT INTO chat_segment "
            "(chat_id, seq, path, first_line_kind, context_info, created_at) "
            "VALUES ('chat-before-upgrade', 0, 'segment-0.jsonl', 'message', '{}', 'now')"
        )

    with pytest.raises(RuntimeError, match="preserved"):
        migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        segment = conn.execute("SELECT chat_id, path FROM chat_segment WHERE seq = 0").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert segment == ("chat-before-upgrade", "segment-0.jsonl")
    assert version == "0001"


def test_migrate_db_adopts_existing_prompt_queue_at_0002(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")
        conn.execute("DROP INDEX idx_prompt_queue_chat_sequence")
        conn.execute(
            "INSERT INTO prompt_queue "
            "(id, chat_id, sequence, payload, state, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (
                "queued-1",
                "chat-1",
                1,
                '{"prompt":"keep me"}',
                "queued",
                "2026-08-03T00:00:00Z",
            ),
        )

    result = migrate_db(db_path)

    assert result["action"] == "upgrade_head"
    with _connect(db_path) as conn, conn:
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
        queue_row = conn.execute(
            "SELECT id, payload FROM prompt_queue WHERE id = 'queued-1'"
        ).fetchone()
        indexes = {row[1] for row in conn.execute("PRAGMA index_list(prompt_queue)")}
    assert version == HEAD
    assert queue_row == ("queued-1", '{"prompt":"keep me"}')
    assert "idx_prompt_queue_chat_sequence" in indexes


def test_migrate_db_rejects_incompatible_existing_prompt_queue(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")
        conn.execute("DROP TABLE prompt_queue")
        conn.execute("CREATE TABLE prompt_queue (id VARCHAR PRIMARY KEY)")

    with pytest.raises(RuntimeError, match="missing columns"):
        migrate_db(db_path)


def test_migrate_db_preserves_tracked_db_with_unknown_revision(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"

    with _connect(db_path) as conn, conn:
        conn.execute("CREATE TABLE alembic_version (version_num VARCHAR NOT NULL)")
        conn.execute("INSERT INTO alembic_version(version_num) VALUES ('unknown-revision')")
        conn.execute("CREATE TABLE stale_alpha_table (id VARCHAR PRIMARY KEY)")
        conn.execute("INSERT INTO stale_alpha_table(id) VALUES ('keep-me')")

    with pytest.raises(RuntimeError, match="preserved"):
        migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        stale_row = conn.execute("SELECT id FROM stale_alpha_table WHERE id = 'keep-me'").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert stale_row == ("keep-me",)
    assert version == "unknown-revision"


def test_migrate_db_adopts_compatible_schema_with_removed_revision(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute(
            "INSERT INTO chat ("
            "id, user_id, workspace_id, title, status, is_pinned, metadata, "
            "extra, created_at, updated_at"
            ") VALUES ('keep-unknown', 'user', NULL, 'Keep unknown', 'active', 0, '{}', '{}', "
            "'now', 'now')"
        )
        conn.execute("UPDATE alembic_version SET version_num = 'removed-alpha-revision'")

    result = migrate_db(db_path)

    assert result["action"] == "adopted_unknown_revision"
    with _connect(db_path) as conn, conn:
        chat = conn.execute("SELECT title FROM chat WHERE id = 'keep-unknown'").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert chat == ("Keep unknown",)
    assert version == HEAD


def test_migrate_db_adopts_untracked_create_all_schema_without_losing_data(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute(
            "INSERT INTO chat ("
            "id, user_id, workspace_id, title, status, is_pinned, metadata, "
            "extra, created_at, updated_at"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "legacy-chat",
                "legacy-user",
                None,
                "Keep this chat",
                "active",
                0,
                "{}",
                "{}",
                "2026-08-13T00:00:00Z",
                "2026-08-13T00:00:00Z",
            ),
        )
        conn.execute("DROP TABLE alembic_version")

    result = migrate_db(db_path)

    assert result["action"] == "adopted_legacy"
    backup_path = Path(result["backup_path"])
    assert backup_path.exists()
    with _connect(db_path) as conn, conn:
        chat = conn.execute("SELECT title FROM chat WHERE id = 'legacy-chat'").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    with _connect(backup_path) as conn, conn:
        backup_chat = conn.execute("SELECT title FROM chat WHERE id = 'legacy-chat'").fetchone()
        backup_tables = {
            row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
    assert chat == ("Keep this chat",)
    assert version == HEAD
    assert backup_chat == ("Keep this chat",)
    assert "alembic_version" not in backup_tables


def test_migrate_db_adopts_compatible_tracked_schema_drift(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute(
            "INSERT INTO chat ("
            "id, user_id, workspace_id, title, status, is_pinned, metadata, "
            "extra, created_at, updated_at"
            ") VALUES ('keep-drift', 'user', NULL, 'Keep drift', 'active', 0, '{}', '{}', "
            "'now', 'now')"
        )
        # The live create_all schema already contains 0002/0003 fields, but
        # a pre-release database can still be stamped at 0001.
        conn.execute("UPDATE alembic_version SET version_num = '0001'")

    result = migrate_db(db_path)

    assert result["action"] == "adopted_schema_drift"
    with _connect(db_path) as conn, conn:
        chat = conn.execute("SELECT title FROM chat WHERE id = 'keep-drift'").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert chat == ("Keep drift",)
    assert version == HEAD


def test_migrate_db_failure_leaves_original_database_unchanged(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        conn.execute(
            "INSERT INTO chat ("
            "id, user_id, workspace_id, title, status, is_pinned, metadata, "
            "extra, created_at, updated_at"
            ") VALUES ('keep-me', 'user', NULL, 'Keep me', 'active', 0, '{}', '{}', 'now', 'now')"
        )
        conn.execute("UPDATE alembic_version SET version_num = '0002'")

    from local_runtime.persistence.sql import upgrade as db_upgrade

    def destructive_failure(cfg, _revision: str) -> None:
        url = cfg.get_main_option("sqlalchemy.url")
        target = Path(url.removeprefix("sqlite+aiosqlite:///"))
        with _connect(target) as conn, conn:
            conn.execute("DELETE FROM chat")
        raise RuntimeError("simulated migration failure")

    monkeypatch.setattr(db_upgrade.alembic_command, "upgrade", destructive_failure)

    with pytest.raises(RuntimeError, match="preserved"):
        migrate_db(db_path)

    with _connect(db_path) as conn, conn:
        chat = conn.execute("SELECT title FROM chat WHERE id = 'keep-me'").fetchone()
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert chat == ("Keep me",)
    assert version == "0002"


def test_migrate_db_does_not_advertise_or_keep_an_incomplete_backup(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)
    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")

    from local_runtime.persistence.sql import upgrade as db_upgrade

    def incomplete_backup(_source: Path, destination: Path) -> None:
        destination.write_bytes(b"partial")
        raise RuntimeError("simulated backup failure")

    monkeypatch.setattr(db_upgrade, "_sqlite_backup", incomplete_backup)

    with pytest.raises(db_upgrade.MigrationPreservedError) as caught:
        migrate_db(db_path)

    assert caught.value.backup_path is None
    assert not list(tmp_path.glob("test.db.pre-migration-*.bak"))
    with _connect(db_path) as conn, conn:
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert version == "0002"


def test_backup_paths_reuse_one_migration_candidate(tmp_path: Path) -> None:
    from local_runtime.persistence.sql import upgrade as db_upgrade

    db_path = tmp_path / "test.db"
    first_backup, first_candidate = db_upgrade._backup_paths(db_path)
    second_backup, second_candidate = db_upgrade._backup_paths(db_path)

    assert first_backup != second_backup
    assert first_candidate == second_candidate
    assert first_candidate.name == ".test.db.migration.tmp"


def test_install_candidate_retries_transient_windows_permission_error(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from local_runtime.persistence.files import atomic as atomic_mod
    from local_runtime.persistence.sql import upgrade as db_upgrade

    candidate_path = tmp_path / ".test.db.migration.tmp"
    db_path = tmp_path / "test.db"
    candidate_path.write_text("new database", encoding="utf-8")
    db_path.write_text("old database", encoding="utf-8")

    real_replace = os.replace
    calls = 0

    def transient_windows_lock(src: object, dst: object) -> None:
        nonlocal calls
        calls += 1
        if calls < 3:
            raise PermissionError(5, "Access is denied")
        real_replace(src, dst)

    monkeypatch.setattr(atomic_mod.os, "replace", transient_windows_lock)
    monkeypatch.setattr(atomic_mod.time, "sleep", lambda _delay: None)

    db_upgrade._install_candidate(candidate_path, db_path)

    assert calls == 3
    assert db_path.read_text(encoding="utf-8") == "new database"
    assert not candidate_path.exists()


def test_migrate_db_cleanup_failure_does_not_mask_original_error(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from local_runtime.persistence.sql import upgrade as db_upgrade

    db_path = tmp_path / "test.db"
    migrate_db(db_path)
    with _connect(db_path) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = '0002'")

    original_error = PermissionError(5, "replace denied")
    cleanup_error = PermissionError(5, "cleanup denied")
    real_remove_candidate = db_upgrade._remove_candidate
    remove_calls = 0

    def install_denied(_candidate_path: Path, _db_path: Path) -> None:
        raise original_error

    def cleanup_denied(candidate_path: Path) -> None:
        nonlocal remove_calls
        remove_calls += 1
        if remove_calls == 1:
            real_remove_candidate(candidate_path)
            return
        raise cleanup_error

    monkeypatch.setattr(db_upgrade, "_install_candidate", install_denied)
    monkeypatch.setattr(db_upgrade, "_remove_candidate", cleanup_denied)

    with pytest.raises(db_upgrade.MigrationPreservedError) as caught:
        migrate_db(db_path)

    assert caught.value.cause is original_error
    assert "cleanup denied" in str(caught.value)
    with _connect(db_path) as conn, conn:
        version = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert version == "0002"


@pytest.mark.asyncio
async def test_filelock_timeout_is_transient_migration_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(db_engine, "MAX_MIGRATION_ATTEMPTS", 1)

    def locked_migrate() -> dict:
        raise Timeout("held by another process")

    with pytest.raises(db_engine.MigrationFailedTerminalError) as exc_info:
        await db_engine._migrate_with_auto_loop(locked_migrate, tmp_path / "test.db")

    assert isinstance(exc_info.value.last_error, Timeout)


def test_transient_migration_error_predicate_only_retries_preserved_permission_error() -> None:
    """A wrapped Windows sharing violation is transient, while unrelated
    wrapped OS failures and schema failures stay terminal."""
    from local_runtime.persistence.sql.upgrade import MigrationPreservedError

    db_path = Path("cairnly.db")
    preserved_permission = MigrationPreservedError(
        db_path, PermissionError(13, "Access is denied")
    )
    preserved_emfile = MigrationPreservedError(
        db_path, OSError(errno.EMFILE, "too many open files")
    )
    preserved_schema = MigrationPreservedError(db_path, RuntimeError("bad schema"))

    assert db_engine._is_transient_migration_error(preserved_permission) is True
    assert db_engine._is_transient_migration_error(preserved_emfile) is False
    assert db_engine._is_transient_migration_error(preserved_schema) is False
    assert db_engine._is_transient_migration_error(OSError("busy")) is True
    assert db_engine._is_transient_migration_error(Timeout("held")) is True
    assert db_engine._is_transient_migration_error(RuntimeError("terminal")) is False


@pytest.mark.asyncio
async def test_migration_preserved_permission_error_cause_is_retried(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """The auto-loop retries a preserved sharing violation and succeeds once
    the stale daemon lets go of the database."""
    from local_runtime.persistence.sql.upgrade import MigrationPreservedError
    from tenacity import wait_none

    monkeypatch.setattr(db_engine, "wait_exponential", lambda **_: wait_none())

    db_path = tmp_path / "test.db"
    attempts = 0

    def locked_migrate() -> dict:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise MigrationPreservedError(
                db_path,
                PermissionError(13, "[WinError 5] Access is denied"),
            )
        return {"action": "upgrade_head", "db_path": str(db_path)}

    result = await db_engine._migrate_with_auto_loop(locked_migrate, db_path)

    assert result["action"] == "upgrade_head"
    assert attempts == 2


@pytest.mark.asyncio
async def test_migration_preserved_non_oserror_cause_stays_terminal(
    tmp_path: Path,
) -> None:
    from local_runtime.persistence.sql.upgrade import MigrationPreservedError

    db_path = tmp_path / "test.db"
    attempts = 0

    def locked_migrate() -> dict:
        nonlocal attempts
        attempts += 1
        raise MigrationPreservedError(db_path, RuntimeError("incompatible schema"))

    with pytest.raises(db_engine.MigrationFailedTerminalError) as exc_info:
        await db_engine._migrate_with_auto_loop(locked_migrate, db_path)

    assert attempts == 1
    assert isinstance(exc_info.value.last_error, MigrationPreservedError)
