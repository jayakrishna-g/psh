"""What runtime.db_backup_pruning may delete, and above all what it may not.

The job deletes database backups, so these tests pin its reach on a real
folder: the newest three of each kind always stay, the rest go only once
they are 30 days old, and nothing that is not one of those three backup
kinds of the live database is ever touched. Names come from the real
producers, so a renamed backup format fails here, not in a user's data folder.
"""

from __future__ import annotations

import importlib
import os
import sqlite3
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.persistence.chat import recovery
from local_runtime.persistence.sql import backup_retention, rebuild, upgrade
from local_runtime.persistence.sql.backup_retention import (
    BACKUP_RETENTION_DAYS,
    BACKUPS_KEPT,
    prune_database_backups,
)
from local_runtime.scheduler import runner as runner_module
from local_runtime.scheduler import shared as shared_module
from structlog.testing import capture_logs

DAY = 24 * 60 * 60
OLD_DAYS = BACKUP_RETENTION_DAYS + 10


@pytest.fixture
def db(tmp_path) -> Path:
    path = tmp_path / "cairnly.db"
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE chat (id INTEGER PRIMARY KEY)")
    return path


def _prune(db: Path) -> None:
    prune_database_backups(settings=SimpleNamespace(db_path=db))


def _backup(db: Path, kind: str, *, days_ago: float, mtime_days_ago: float | None = None) -> Path:
    """A backup named the way its producer names one, taken ``days_ago``."""
    taken = datetime.now(UTC) - timedelta(days=days_ago)
    if kind == "pre-chat-recovery":
        name = f"{db.name}.pre-chat-recovery-{taken.strftime('%Y%m%dT%H%M%S%fZ')}.bak"
    else:
        token = os.urandom(4).hex()
        name = f"{db.name}.{kind}-{taken.strftime('%Y%m%dT%H%M%SZ')}-{token}.bak"
    path = db.with_name(name)
    path.write_bytes(b"backup")
    mtime = time.time() - (days_ago if mtime_days_ago is None else mtime_days_ago) * DAY
    os.utime(path, (mtime, mtime))
    return path


def test_every_producer_names_a_backup_the_job_recognises(db):
    """Pinned to the real name builders: a format change must update the job."""
    migration, _candidate = upgrade._backup_paths(db)
    rebuilt = rebuild._preserved_path(db)
    recovered = recovery._backup_database(db)  # writes a real backup
    migration.write_bytes(b"x")
    rebuilt.write_bytes(b"x")

    found = backup_retention._backups_by_kind(db.parent, db.name)

    assert [path for _, path, _ in found["pre-migration"]] == [migration]
    assert [path for _, path, _ in found["pre-rebuild"]] == [rebuilt]
    assert [path for _, path, _ in found["pre-chat-recovery"]] == [recovered]


def test_old_backups_beyond_the_newest_three_are_deleted(db):
    kept = [_backup(db, "pre-migration", days_ago=OLD_DAYS + i) for i in range(BACKUPS_KEPT)]
    old = [_backup(db, "pre-migration", days_ago=OLD_DAYS + 10 + i) for i in range(4)]

    _prune(db)

    assert all(path.exists() for path in kept)  # the newest three, however old
    assert not any(path.exists() for path in old)
    assert db.exists()


def test_backups_younger_than_the_retention_are_kept(db):
    recent = [_backup(db, "pre-migration", days_ago=i) for i in range(6)]

    _prune(db)

    assert all(path.exists() for path in recent)


def test_the_newest_three_are_kept_per_kind(db):
    """A run of migrations must not push out the only rebuild backup."""
    migrations = [_backup(db, "pre-migration", days_ago=OLD_DAYS + i) for i in range(5)]
    rebuilds = [_backup(db, "pre-rebuild", days_ago=OLD_DAYS + 100 + i) for i in range(2)]
    recoveries = [_backup(db, "pre-chat-recovery", days_ago=OLD_DAYS + i) for i in range(4)]

    _prune(db)

    assert [path.exists() for path in migrations] == [True, True, True, False, False]
    assert all(path.exists() for path in rebuilds)
    assert [path.exists() for path in recoveries] == [True, True, True, False]


def test_an_old_name_with_a_recent_mtime_is_kept(db):
    """Old by both clocks, or not deleted: a copied or restored file stays."""
    for i in range(BACKUPS_KEPT):
        _backup(db, "pre-migration", days_ago=i)
    touched = _backup(db, "pre-migration", days_ago=OLD_DAYS, mtime_days_ago=1)
    renamed = _backup(db, "pre-migration", days_ago=1, mtime_days_ago=OLD_DAYS)

    _prune(db)

    assert touched.exists()
    assert renamed.exists()


def test_nothing_but_the_live_databases_backups_is_touched(db):
    for i in range(BACKUPS_KEPT):
        _backup(db, "pre-rebuild", days_ago=OLD_DAYS + i)
    old_rebuild = _backup(db, "pre-rebuild", days_ago=OLD_DAYS + 50)
    raw_name = old_rebuild.name + ".raw"
    untouchable = [
        db.with_name(raw_name),  # salvage bundle of a corrupt database
        db.with_name(raw_name + "-wal"),
        db.with_name("cairnly.db-wal"),
        db.with_name("cairnly.db.stale-0003.bak"),
        db.with_name("cairnly.db.cleaned-20260804-131516.bak"),
        db.with_name(".cairnly.db.migration.tmp"),
        db.with_name("cairnly.db.pre-migration-20200101T000000Z-zzzzzzzz.bak"),  # not hex
        db.with_name("cairnly.db.pre-migration-20200101T000000Z-abcd1234.bak.old"),
        db.with_name("other.db.pre-migration-20200101T000000Z-abcd1234.bak"),
    ]
    old = time.time() - (OLD_DAYS + 400) * DAY
    for path in untouchable:
        path.write_bytes(b"keep")
        os.utime(path, (old, old))

    _prune(db)

    assert not old_rebuild.exists()
    assert all(path.exists() for path in untouchable)
    assert db.exists()


def test_a_backup_shaped_directory_is_left_alone(db):
    for i in range(BACKUPS_KEPT):
        _backup(db, "pre-migration", days_ago=OLD_DAYS + i)
    folder = db.with_name("cairnly.db.pre-migration-20200101T000000Z-abcd1234.bak")
    folder.mkdir()
    (folder / "inside").write_text("keep")

    _prune(db)

    assert (folder / "inside").exists()


def test_symlinks_are_never_followed(tmp_path, db):
    for i in range(BACKUPS_KEPT):
        _backup(db, "pre-migration", days_ago=OLD_DAYS + i)
    target = tmp_path / "elsewhere.bak"
    target.write_bytes(b"keep")
    old = time.time() - (OLD_DAYS + 400) * DAY
    os.utime(target, (old, old))
    link = db.with_name("cairnly.db.pre-migration-20200101T000000Z-abcd1234.bak")
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("symlinks need privileges on this platform")

    _prune(db)

    assert link.is_symlink()
    assert target.exists()


def test_a_backup_held_open_is_counted_and_kept(db, monkeypatch):
    """An antivirus scan or a sync tool holding a backup: it stays for the
    next run, and the run says how many it could not delete."""
    kept = [_backup(db, "pre-migration", days_ago=OLD_DAYS + i) for i in range(BACKUPS_KEPT)]
    held, free = (_backup(db, "pre-migration", days_ago=OLD_DAYS + 10 + i) for i in range(2))
    real_unlink = Path.unlink

    def unlink(self, *args, **kwargs):
        if self == held:
            raise PermissionError(13, "The process cannot access the file", str(self))
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink)
    with capture_logs() as logs:
        _prune(db)

    assert held.exists() and not free.exists()
    assert all(path.exists() for path in kept)
    done = next(entry for entry in logs if entry["event"] == "db_backup_prune_complete")
    assert (done["removed_files"], done["skipped_files"]) == (1, 1)


def test_a_run_with_nothing_to_delete_still_says_so(db):
    young = _backup(db, "pre-migration", days_ago=1)

    with capture_logs() as logs:
        _prune(db)

    assert young.exists()
    done = [entry for entry in logs if entry["event"] == "db_backup_prune_complete"]
    assert [(entry["removed_files"], entry["skipped_files"]) for entry in done] == [(0, 0)]


def test_a_disabled_run_says_why(tmp_path):
    with capture_logs() as logs:
        _prune(tmp_path / "missing" / "cairnly.db")

    assert [entry["reason"] for entry in logs if entry["event"] == "db_backup_prune_disabled"] == [
        "no_data_folder"
    ]


@pytest.mark.skipif(os.name != "nt", reason="directory junctions are a Windows feature")
def test_a_data_folder_behind_a_junction_is_left_alone(tmp_path):
    import subprocess

    real = tmp_path / "real"
    real.mkdir()
    with sqlite3.connect(real / "cairnly.db") as conn:
        conn.execute("CREATE TABLE chat (id INTEGER PRIMARY KEY)")
    old = [_backup(real / "cairnly.db", "pre-migration", days_ago=OLD_DAYS + i) for i in range(5)]
    link = tmp_path / "linked"
    made = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(real)], capture_output=True, check=False
    )
    if made.returncode != 0:
        pytest.skip(f"cannot create a junction here: {made.stderr!r}")

    with capture_logs() as logs:
        _prune(link / "cairnly.db")

    assert all(path.exists() for path in old)
    assert any(
        entry["event"] == "db_backup_prune_disabled" and entry["reason"] == "data_folder_is_a_link"
        for entry in logs
    )


def test_a_same_second_tie_keeps_the_most_recently_written(db):
    """Two backups named for the same second: the mtime decides which of them
    is among the newest three, not the order the folder lists them in."""
    taken = (datetime.now(UTC) - timedelta(days=OLD_DAYS)).strftime("%Y%m%dT%H%M%SZ")
    paths = []
    for i in range(BACKUPS_KEPT + 1):
        # Names list in the opposite order to the mtimes, so the folder's own
        # order cannot pass the test by luck.
        path = db.with_name(f"{db.name}.pre-migration-{taken}-{9 - i:08x}.bak")
        path.write_bytes(b"backup")
        mtime = time.time() - (OLD_DAYS + i) * DAY  # paths[0] written last
        os.utime(path, (mtime, mtime))
        paths.append(path)

    _prune(db)

    assert [path.exists() for path in paths] == [True] * BACKUPS_KEPT + [False]


def test_a_backup_name_with_an_impossible_time_is_kept_and_noted(db):
    odd = db.with_name(f"{db.name}.pre-migration-20261301T000000Z-{os.urandom(4).hex()}.bak")
    odd.write_bytes(b"backup")
    old = time.time() - OLD_DAYS * DAY
    os.utime(odd, (old, old))

    with capture_logs() as logs:
        _prune(db)

    assert odd.exists()
    assert any(entry["event"] == "db_backup_name_unparsed" for entry in logs)


def test_a_missing_folder_is_not_an_error(tmp_path):
    _prune(tmp_path / "gone" / "cairnly.db")


def test_it_is_declared_daily():
    if "runtime.db_backup_pruning" not in runner_module.registered_ids():
        # A scheduler test emptied the shared registry; re-import to declare.
        importlib.reload(backup_retention)
    spec = shared_module._registry["runtime.db_backup_pruning"]

    assert spec.func is backup_retention.prune_database_backups
    assert spec.every is not None
    assert spec.every.period == timedelta(days=1)
