"""Process death at migration publication boundaries must preserve user data."""

from __future__ import annotations

import hashlib
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

import pytest
from local_runtime.persistence.sql.upgrade import migrate_db

from tests.runtime._deadlines import budget

CHILD_CODE = """
import sys, time
from pathlib import Path
from local_runtime.persistence.sql import upgrade
database, marker, stage = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
original_validate = upgrade._validate_candidate
original_replace = upgrade.atomic_replace
def pause():
    marker.write_text(stage)
    while True:
        time.sleep(1)
def validate(path, head):
    original_validate(path, head)
    if stage == 'validated':
        pause()
def replace(source, target):
    if stage == 'before_replace':
        pause()
    original_replace(source, target)
    if stage == 'after_replace':
        pause()
upgrade._validate_candidate = validate
upgrade.atomic_replace = replace
upgrade.migrate_db(database)
"""


@pytest.mark.parametrize("stage", ["validated", "before_replace", "after_replace"])
def test_process_death_during_migration_preserves_history_and_restarts(tmp_path: Path, stage):
    database = tmp_path / "cairnly.db"
    migrate_db(database)
    with closing(sqlite3.connect(database)) as conn, conn:
        head = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
        conn.execute(
            "INSERT INTO chat (id, user_id, workspace_id, title, status, is_pinned, "
            "metadata, extra, created_at, updated_at) "
            "VALUES ('keep', 'user', NULL, 'Keep this history', 'active', 0, '{}', '{}', 'now', 'now')"
        )
        conn.execute("UPDATE alembic_version SET version_num = '0002'")
    transcript = tmp_path / "segment-000.jsonl"
    transcript.write_text('{"kind":"model_message","id":"keep"}\n')
    original_db = hashlib.sha256(database.read_bytes()).hexdigest()
    original_transcript = transcript.read_bytes()
    marker = tmp_path / "boundary-reached"

    with (tmp_path / "child.log").open("w") as log:
        child = subprocess.Popen(
            [sys.executable, "-c", CHILD_CODE, str(database), str(marker), stage],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + budget(20)
            while not marker.exists() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            assert marker.exists(), (tmp_path / "child.log").read_text()
            child.kill()
            child.wait(timeout=5)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)

    if stage != "after_replace":
        assert hashlib.sha256(database.read_bytes()).hexdigest() == original_db
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
        assert conn.execute("SELECT title FROM chat WHERE id='keep'").fetchone() == (
            "Keep this history",
        )
    assert transcript.read_bytes() == original_transcript
    backups = list(tmp_path.glob("cairnly.db.pre-migration-*.bak"))
    assert backups
    with closing(sqlite3.connect(backups[0])) as conn:
        assert conn.execute("SELECT title FROM chat WHERE id='keep'").fetchone() == (
            "Keep this history",
        )

    # A fresh process recovers an abandoned candidate or accepts the completed
    # replacement; it must neither restore old content nor duplicate history.
    recovered = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; from pathlib import Path; "
            "from local_runtime.persistence.sql.upgrade import migrate_db; migrate_db(Path(sys.argv[1]))",
            str(database),
        ],
        capture_output=True,
        text=True,
        timeout=budget(20),
    )
    assert recovered.returncode == 0, recovered.stderr
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (head,)
        assert conn.execute("SELECT count(*) FROM chat WHERE id='keep'").fetchone() == (1,)
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
    assert transcript.read_bytes() == original_transcript
    assert not (tmp_path / ".cairnly.db.migration.tmp").exists()
