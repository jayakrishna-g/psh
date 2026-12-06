"""Runtime housekeeping jobs.

The first adopter of :mod:`local_runtime.scheduler`, and a fair example of
what belongs there: log pruning has to happen *at a time* (not every N
seconds while the app runs), and it has to still happen on a laptop that was
asleep at 03:15 — which is the pair of properties APScheduler provides and
``PeriodicTask`` does not.

Nothing here touches user data, only runtime log files — but not only this
runtime's own. ``<log root>/runtime`` holds one directory per instance: every
version, profile and Cairnly account that has run under this log root. Their old
logs are pruned too; that is the point, since nothing else ever removes them
and they accumulate without bound. This instance's own directory is never
touched, and neither is any instance that wrote a file in the retention
window. The reach is enforced, not assumed — see :func:`prune_old_logs`.

:func:`maintain_main_database` is the other kind of job: no clock time, just
"about once a week, while nothing is streaming" — :meth:`scheduler.every`.
"""

from __future__ import annotations

import re
import sqlite3
import stat
import time
from contextlib import closing
from datetime import timedelta
from pathlib import Path
from typing import Annotated, Any

import structlog
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.event_bus.providers import get_runtime_settings, get_session_manager
from local_runtime.scheduler import Depends, scheduler
from local_runtime.settings import runtime_instance_logs_root, runtime_logs_dir

logger = structlog.get_logger(__name__)

#: How long a log file is worth keeping. Long enough to debug something a
#: user reports days later, short enough that the directory does not grow
#: without bound.
LOG_RETENTION_DAYS = 14

#: The files an instance directory's logs are written as: ``runtime.log``,
#: ``server.log``, ``setup.ndjson`` and their numbered rotations
#: (``lazy-install.ndjson.1``). Anything else in there — the lazy-install
#: ``.json`` markers, say — is not a log and is never deleted.
LOG_FILE_PATTERN = re.compile(r"^[A-Za-z0-9._-]+\.(?:log|ndjson)(?:\.\d+)?$")


def _log_root() -> Path:
    # Built from the log root, never as runtime_logs_dir().parent: a
    # CAIRNLY_RUNTIME_LOG_DIR override can put the current instance's directory
    # anywhere, and that directory's parent is then someone else's folder.
    return runtime_instance_logs_root()


@scheduler.cron(id="runtime.log_pruning", hour=3, minute=15)
def prune_old_logs() -> None:
    """Delete runtime log files older than :data:`LOG_RETENTION_DAYS`.

    Deliberately narrow, because a wrong path here deletes someone's files:

    * only ``<log root>/runtime/<instance>/`` — one level of instance
      directories under the fixed root, never a recursive walk;
    * only files named like logs (:data:`LOG_FILE_PATTERN`), never a
      subdirectory's contents, never through a symlink or a Windows
      directory junction (which ``lstat`` reports as a plain directory);
    * never this instance's own directory, wherever it lives;
    * never an instance that is still in use: one with any file written in
      the retention window is left alone entirely, old files included. That
      covers another running runtime, and this one when it logs under a
      directory this function cannot name (a user-scoped runtime logs under
      its user's id). A running instance keeps its own logs bounded by
      rotation; unlinking an idle ``access.log`` it holds open would lose
      what it writes next.

    An instance directory left empty is removed; the root never is.
    """
    root = _log_root()
    if not root.is_dir() or _is_link_or_junction(root):
        return
    live = runtime_logs_dir().resolve()
    cutoff = time.time() - LOG_RETENTION_DAYS * 24 * 60 * 60
    removed = 0
    freed = 0
    for instance in _instance_dirs(root):
        resolved = instance.resolve()
        if resolved == live or resolved in live.parents:
            # This process's own logs, or a directory holding them.
            continue
        children = _children(instance)
        if _in_use(children, cutoff):
            continue
        for path in children:
            size = _prunable_size(path, cutoff)
            if size is None:
                continue
            try:
                path.unlink()
            except OSError as exc:
                # A file another process holds open is normal on Windows; it
                # will be older still tomorrow.
                logger.debug("log_prune_skipped", path=str(path), error=str(exc))
                continue
            removed += 1
            freed += size
        _remove_if_empty(instance)

    if removed:
        logger.info(
            "log_prune_complete",
            removed_files=removed,
            freed_bytes=freed,
            retention_days=LOG_RETENTION_DAYS,
        )


def _is_link_or_junction(path: Path) -> bool:
    """Whether ``path`` leads somewhere else: a symlink, or a Windows
    directory junction. A junction needs no privilege to create and ``lstat``
    reports it as a plain directory, so it has to be asked for by name. One
    that cannot be examined counts as a link: when in doubt, stay out."""
    try:
        return path.is_symlink() or bool(getattr(path, "is_junction", lambda: False)())
    except OSError:
        return True


def _instance_dirs(root: Path) -> list[Path]:
    """Real directories directly under ``root``: no symlinks, no junctions."""
    dirs: list[Path] = []
    for child in _children(root):
        try:
            mode = child.lstat().st_mode
        except OSError:
            continue
        if stat.S_ISDIR(mode) and not _is_link_or_junction(child):
            dirs.append(child)
    return dirs


def _in_use(children: list[Path], cutoff: float) -> bool:
    """Whether any regular file among ``children`` was written since
    ``cutoff``: a sign the instance is still running, or ran recently."""
    for path in children:
        try:
            info = path.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_mtime >= cutoff:
            return True
    return False


def _prunable_size(path: Path, cutoff: float) -> int | None:
    """``path``'s size if it is an old, regular log file; else ``None``."""
    if not LOG_FILE_PATTERN.match(path.name):
        return None
    try:
        info = path.lstat()  # lstat: a symlink is not a regular file here
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_mtime >= cutoff:
        return None
    return info.st_size


def _children(directory: Path) -> list[Path]:
    try:
        return list(directory.iterdir())
    except OSError:
        return []


def _remove_if_empty(directory: Path) -> None:
    try:
        next(directory.iterdir())
    except StopIteration:
        try:
            directory.rmdir()
        except OSError:
            pass
    except OSError:
        pass


#: How often ``cairnly.db`` gets its upkeep. Nothing about it is urgent; weekly
#: keeps the write-ahead log from sitting at its high-water size for long.
DB_MAINTENANCE_PERIOD = timedelta(days=7)

#: How long the maintenance connection waits for another connection. Kept
#: short on purpose: while ``wal_checkpoint(TRUNCATE)`` waits for a reader,
#: SQLite holds back every new write, a chat's save included (measured: a
#: save waited the full timeout). Giving up early only costs a retry an hour
#: later.
DB_BUSY_TIMEOUT_MS = 1000

#: Rows ``PRAGMA optimize`` samples per index when it refreshes statistics,
#: so the run stays fast however large the database grows.
DB_ANALYSIS_LIMIT = 400


#: Chat states in which a turn is starting, running or being saved, the
#: times a chat writes to ``cairnly.db``. A chat waiting for an approval writes
#: nothing while it waits, and may wait for hours, so it does not hold the
#: job back.
BUSY_CHAT_STATES = frozenset(
    {ChatLifecycleState.PREPARING, ChatLifecycleState.STREAMING, ChatLifecycleState.PERSISTING}
)


class CheckpointBusyError(RuntimeError):
    """Another connection, a reader or a writer, kept the write-ahead log from
    being reset."""


def no_turn_running(manager: Annotated[Any, Depends(get_session_manager)]) -> bool:
    """True while no chat is starting, running or saving a turn: database
    upkeep waits for a quiet moment. Saving counts too: it is the write right
    after a turn ends, when a check may land."""
    agents = manager.chat_agents
    return not any(
        (agent := agents.get(chat_id)) is not None and agent.state in BUSY_CHAT_STATES
        for chat_id in agents.active_chat_ids()
    )


@scheduler.every(
    id="runtime.db_maintenance",
    period=DB_MAINTENANCE_PERIOD,
    when=no_turn_running,
)
def maintain_main_database(settings: Annotated[Any, Depends(get_runtime_settings)]) -> None:
    """Refresh query statistics and shrink the write-ahead log of ``cairnly.db``.

    Nothing else maintains this database. SQLite checkpoints its WAL as it
    goes but never shrinks the file, so it stays at the largest size a burst
    of writes ever gave it — several times the database itself on a real
    install. ``wal_checkpoint(TRUNCATE)`` folds the log into the database and
    resets it to zero bytes.

    It works on its own short-lived connection, never the runtime's pooled
    ones, and changes no application data (``PRAGMA optimize`` may rewrite
    SQLite's own statistics table). Another connection in the way, a reader
    holding the log or a writer mid-transaction, makes the run fail
    (:class:`CheckpointBusyError`, or ``database is locked``), so the
    scheduler tries again an hour later instead of waiting another week.
    """
    path = Path(settings.db_path)
    if not path.is_file():
        return
    wal = path.with_name(path.name + "-wal")
    wal_before = _size(wal)
    # isolation_level=None: autocommit, since a checkpoint cannot run inside
    # a transaction.
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute(f"PRAGMA busy_timeout={DB_BUSY_TIMEOUT_MS}")
        db.execute(f"PRAGMA analysis_limit={DB_ANALYSIS_LIMIT}")
        # 0x10002: the form SQLite recommends for a connection that has run no
        # queries of its own — consider every table, not just ones it used.
        db.execute("PRAGMA optimize=0x10002")
        busy, _log_frames, _checkpointed = db.execute(
            "PRAGMA wal_checkpoint(TRUNCATE)"
        ).fetchone()
    if busy:
        raise CheckpointBusyError(f"{path.name}: another connection kept the write-ahead log in use")
    logger.info(
        "db_maintenance_complete",
        db=path.name,
        wal_bytes_before=wal_before,
        wal_bytes_after=_size(wal),
    )


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0
