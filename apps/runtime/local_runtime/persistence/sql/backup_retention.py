"""Retention for the SQLite backups the runtime takes of ``cairnly.db``.

Three code paths copy the database before changing it, and none ever removes
the copy: a schema migration (:mod:`.upgrade`), a rebuild from chat files
(:mod:`.rebuild`) and chat recovery (``persistence/chat/recovery.py``). One
lands beside the database on every release that migrates, so the folder grows
by a database-sized file per update — 31 of them on one beta install.

:func:`prune_database_backups` keeps the newest :data:`BACKUPS_KEPT` of each
kind no matter how old, and deletes the rest once they are older than
:data:`BACKUP_RETENTION_DAYS`. Like log pruning, its reach is pinned down,
because a wrong match here deletes someone's data:

* only files beside the live database, named exactly as those three producers
  name them (:data:`BACKUP_KINDS`), with the timestamp they wrote;
* never a ``.bak.raw`` salvage bundle: :mod:`.rebuild` writes one only when a
  database was too damaged to back up, and it is kept for manual recovery;
* regular files only, never through a symlink or a Windows junction;
* old by both the timestamp in the name and the file's mtime.
"""

from __future__ import annotations

import re
import stat
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any

import structlog

from local_runtime.event_bus.providers import get_runtime_settings
from local_runtime.scheduler import Depends, scheduler

logger = structlog.get_logger(__name__)

#: How many backups of each kind are kept regardless of age: enough to step
#: back a few releases, or past a recovery that went wrong.
BACKUPS_KEPT = 3

#: Backups beyond the newest few are deleted once they are this old.
BACKUP_RETENTION_DAYS = 30

#: Each producer's name suffix (after ``<db name>.``) and the format of the
#: UTC timestamp it embeds. Matched in full (``fullmatch``): anything else is
#: not ours.
BACKUP_KINDS: dict[str, tuple[re.Pattern[str], str]] = {
    "pre-migration": (
        re.compile(r"^pre-migration-(\d{8}T\d{6}Z)-[0-9a-f]{8}\.bak$"),
        "%Y%m%dT%H%M%SZ",
    ),
    "pre-rebuild": (
        re.compile(r"^pre-rebuild-(\d{8}T\d{6}Z)-[0-9a-f]{8}\.bak$"),
        "%Y%m%dT%H%M%SZ",
    ),
    "pre-chat-recovery": (
        re.compile(r"^pre-chat-recovery-(\d{8}T\d{12}Z)\.bak$"),
        "%Y%m%dT%H%M%S%fZ",
    ),
}


# No ``when`` condition, unlike runtime.db_maintenance: this job never opens
# the live database or its -wal/-shm files, it only unlinks old backups beside
# them, so a chat in progress has nothing to contend with.
@scheduler.every(id="runtime.db_backup_pruning", period=timedelta(days=1))
def prune_database_backups(settings: Annotated[Any, Depends(get_runtime_settings)]) -> None:
    """Delete ``cairnly.db`` backups beyond the newest few once they are old."""
    db_path = Path(settings.db_path)
    folder = db_path.parent
    # Each early return says why: the run still counts as succeeded, and an
    # install whose data folder sits behind a link would otherwise never learn
    # why its backups pile up.
    if not folder.is_dir():
        logger.info("db_backup_prune_disabled", reason="no_data_folder", folder=str(folder))
        return
    if _leads_elsewhere(folder):
        logger.info("db_backup_prune_disabled", reason="data_folder_is_a_link", folder=str(folder))
        return
    cutoff = time.time() - BACKUP_RETENTION_DAYS * 24 * 60 * 60
    removed = 0
    skipped = 0
    freed = 0
    for backups in _backups_by_kind(folder, db_path.name).values():
        # Newest first; the first BACKUPS_KEPT survive whatever their age. The
        # mtime breaks a tie between two backups taken in the same second.
        backups.sort(key=lambda backup: (backup[0], backup[2].st_mtime), reverse=True)
        for taken_at, path, info in backups[BACKUPS_KEPT:]:
            if taken_at >= cutoff or info.st_mtime >= cutoff:
                continue
            try:
                path.unlink()
            except OSError as exc:
                # Held open (an antivirus scan, a sync tool): older still
                # tomorrow. Counted, so one held for good does not go unseen.
                logger.info("db_backup_prune_skipped", path=str(path), error=str(exc))
                skipped += 1
                continue
            removed += 1
            freed += info.st_size

    # Every run says what it did, a run with nothing to do included, as
    # version pruning does: "ran, found nothing" is then told from "never ran".
    logger.info(
        "db_backup_prune_complete",
        removed_files=removed,
        skipped_files=skipped,
        freed_bytes=freed,
        kept_per_kind=BACKUPS_KEPT,
        retention_days=BACKUP_RETENTION_DAYS,
    )


def _leads_elsewhere(path: Path) -> bool:
    """Whether ``path`` is a symlink or a Windows directory junction: the test
    log pruning applies. A junction needs no privilege to create and ``lstat``
    reports it as a plain directory. One that cannot be examined counts as a
    link: when in doubt, stay out."""
    try:
        return path.is_symlink() or bool(getattr(path, "is_junction", lambda: False)())
    except OSError:
        return True


def _backups_by_kind(folder: Path, db_name: str) -> dict[str, list[tuple[float, Path, Any]]]:
    """``db_name``'s backups in ``folder``, as (taken at, path, lstat) per kind."""
    prefix = db_name + "."
    found: dict[str, list[tuple[float, Path, Any]]] = {kind: [] for kind in BACKUP_KINDS}
    try:
        children = list(folder.iterdir())
    except OSError:
        return found
    for path in children:
        if not path.name.startswith(prefix):
            continue
        rest = path.name[len(prefix) :]
        for kind, (pattern, timestamp_format) in BACKUP_KINDS.items():
            match = pattern.fullmatch(rest)
            if match is None:
                continue
            try:
                taken_at = (
                    datetime.strptime(match.group(1), timestamp_format)
                    .replace(tzinfo=UTC)
                    .timestamp()
                )
            except ValueError:
                # Shaped like a backup, but its timestamp is not a real time (a
                # hand-renamed file): kept, and noted for a field report.
                logger.debug("db_backup_name_unparsed", path=str(path))
                break
            try:
                info = path.lstat()  # lstat: a symlink is not a regular file here
            except OSError:
                break
            if stat.S_ISREG(info.st_mode):
                found[kind].append((taken_at, path, info))
            break
    return found
