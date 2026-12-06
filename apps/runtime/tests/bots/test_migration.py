"""Production upgrades add bot persistence without replacing user data."""

import sqlite3
from contextlib import closing

import pytest
from alembic import command
from local_runtime.persistence.sql.upgrade import _build_alembic_config, migrate_db


@pytest.mark.parametrize("previous_revision", ["0005", "0007", "0010", "0011", "0012", "0012_bot_requests", "0013"])
def test_existing_runtime_database_gains_bot_history_without_losing_chats(
    tmp_path, previous_revision
):
    path = tmp_path / "cairnly.db"
    command.upgrade(_build_alembic_config(path), previous_revision)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO chat(id,user_id,title,status,is_pinned,metadata,extra,created_at,updated_at) VALUES ('existing','alice','Preserve me','active',0,'{}','{}','now','now')"
        )
        db.commit()
        had_bot_history = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_turn'"
        ).fetchone() is not None
        if had_bot_history:
            db.execute(
                "INSERT INTO bot_turn(account_id,bot_id,binding_id,request_id,user_text,assistant_text,status,error_code,owner_id,version,created_at,updated_at) VALUES ('alice','helper','binding','request','Question','Saved answer','complete',NULL,'owner',1,1,2)"
            )
            db.commit()
    migrate_db(path)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT title FROM chat WHERE id='existing'").fetchone() == (
            "Preserve me",
        )
        assert db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_turn'"
        ).fetchone() == ("bot_turn",)
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"steering_queue", "background_task", "bot_turn", "bot_request"} <= tables
        if had_bot_history:
            assert db.execute(
                "SELECT assistant_text FROM bot_turn WHERE request_id='request'"
            ).fetchone() == ("Saved answer",)
        columns = {row[1] for row in db.execute("PRAGMA table_info(bot_turn)")}
        assert {
            "id",
            "account_id",
            "bot_id",
            "binding_id",
            "request_id",
            "user_text",
            "assistant_text",
            "status",
            "owner_id",
            "protocol_state",
        } <= columns
        assert "chat_mode" in {row[1] for row in db.execute("PRAGMA table_info(scheduled_task)")}
    migrate_db(path)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT COUNT(*) FROM chat WHERE id='existing'").fetchone() == (1,)


@pytest.mark.parametrize(
    ("schema_revision", "published_revision"),
    [("0012_bot_requests", "0012"), ("0013", "0013")],
    ids=["legacy-beta-request-receipts", "published-beta-a2a-state"],
)
def test_beta_revision_collision_preserves_bot_receipts_and_scheduled_tasks(
    tmp_path, schema_revision, published_revision
):
    path = tmp_path / "beta.db"
    command.upgrade(_build_alembic_config(path), schema_revision)
    with closing(sqlite3.connect(path)) as db, db:
        # Recreate the schema and stamp used by beta builds before master added
        # scheduled-task chat modes. In particular, their 0012 meant receipts.
        db.execute("UPDATE alembic_version SET version_num = ?", (published_revision,))
        db.execute(
            "INSERT INTO bot_turn(account_id,bot_id,binding_id,request_id,user_text,assistant_text,status,error_code,owner_id,version,created_at,updated_at) VALUES ('alice','iron','binding','request','Question','Saved answer','complete',NULL,'owner',1,1,2)"
        )
        db.execute(
            "INSERT INTO bot_request(account_id,request_id,bot_id,revision,prompt,message_id,created_at) VALUES ('alice','request','iron','catalog-v1','Question','om_saved',1)"
        )
        db.execute(
            "INSERT INTO workspace(id,workspace_root,client_context,created_at,updated_at,last_accessed_at) VALUES ('ws','/workspace','{}','now','now','now')"
        )
        db.execute(
            "INSERT INTO scheduled_task(id,workspace_id,title,prompt,schedule_type,timezone,created_at,updated_at) VALUES ('task','ws','Keep my task','Continue','interval','UTC','now','now')"
        )
        if schema_revision == "0013":
            db.execute("UPDATE bot_turn SET protocol_state = ?", ('{"task_id":"remote-task"}',))

    for _ in range(2):
        migrate_db(path)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT assistant_text FROM bot_turn").fetchone() == ("Saved answer",)
            assert db.execute("SELECT message_id FROM bot_request").fetchone() == ("om_saved",)
            assert db.execute("SELECT title,chat_mode FROM scheduled_task").fetchone() == ("Keep my task", "new")
            if schema_revision == "0013":
                assert db.execute("SELECT protocol_state FROM bot_turn").fetchone() == ('{"task_id":"remote-task"}',)
