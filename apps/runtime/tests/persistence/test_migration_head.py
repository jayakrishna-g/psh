"""The Alembic-free "already at head" check that lets most starts skip Alembic."""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from local_runtime.persistence.sql import migration_head
from local_runtime.persistence.sql import upgrade as db_upgrade
from local_runtime.persistence.sql.engine import init_db
from local_runtime.persistence.sql.migration_head import database_at_head, script_head_revision
from local_runtime.persistence.sql.upgrade import migrate_db


def _set_revision(db_path: Path, revision: str) -> None:
    with closing(sqlite3.connect(db_path)) as conn, conn:
        conn.execute("UPDATE alembic_version SET version_num = ?", (revision,))


def _scripts(tmp_path: Path, *bodies: str) -> Path:
    versions = tmp_path / "versions"
    versions.mkdir()
    for index, body in enumerate(bodies):
        (versions / f"{index:04d}_step.py").write_text(body, encoding="utf-8")
    return versions


def test_script_head_matches_alembic() -> None:
    from alembic.script import ScriptDirectory

    expected = ScriptDirectory.from_config(db_upgrade._build_alembic_config(Path("unused.db"))).get_current_head()

    assert script_head_revision() == expected


def test_script_head_reads_annotated_and_plain_assignments(tmp_path: Path) -> None:
    versions = _scripts(
        tmp_path,
        'revision: str = "a"\ndown_revision: str | None = None\n',
        'revision = "b"\ndown_revision = "a"\nbranch_labels = None\ndepends_on = None\n',
    )

    assert script_head_revision(versions) == "b"


@pytest.mark.parametrize(
    "second",
    [
        'revision = "b"\ndown_revision = None\n',  # two heads
        'revision = "a"\ndown_revision = None\n',  # duplicate revision id
        'revision = make_id()\ndown_revision = "a"\n',  # not a literal
        'revision = "b"\n',  # no down_revision
        'revision = "b"\ndown_revision = "a"\ndepends_on = "x"\n',
        'revision = "b"\ndown_revision = "a"\nbranch_labels = ("x",)\n',
        "revision = (\n",  # unparsable
    ],
)
def test_script_head_is_unknown_when_unsure(tmp_path: Path, second: str) -> None:
    versions = _scripts(tmp_path, 'revision = "a"\ndown_revision = None\n', second)

    assert script_head_revision(versions) is None


def test_database_at_head_only_for_a_current_tracked_database(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    assert database_at_head(db_path) is False
    assert not db_path.exists()

    migrate_db(db_path)
    assert database_at_head(db_path) is True

    _set_revision(db_path, "0002")
    assert database_at_head(db_path) is False

    untracked = tmp_path / "untracked.db"
    with closing(sqlite3.connect(untracked)) as conn, conn:
        conn.execute("CREATE TABLE chat (id TEXT)")
    assert database_at_head(untracked) is False


def test_database_at_head_is_false_when_the_head_is_unknown(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db_path = tmp_path / "test.db"
    migrate_db(db_path)
    monkeypatch.setattr(migration_head, "script_head_revision", lambda: None)

    assert database_at_head(db_path) is False


@pytest.mark.asyncio
async def test_prod_init_skips_alembic_only_for_a_current_database(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db_path = tmp_path / "test.db"
    await asyncio.to_thread(migrate_db, db_path)
    calls: list[Path] = []
    real_migrate_db = db_upgrade.migrate_db

    def spy(path: Path, **kwargs: object) -> dict:
        calls.append(path)
        return real_migrate_db(path, **kwargs)

    monkeypatch.setattr(db_upgrade, "migrate_db", spy)

    engine, _ = await init_db(db_path, dev_mode=False)
    await engine.dispose()
    assert calls == []

    _set_revision(db_path, "0002")
    engine, _ = await init_db(db_path, dev_mode=False)
    await engine.dispose()
    assert calls == [db_path]
    assert database_at_head(db_path) is True
