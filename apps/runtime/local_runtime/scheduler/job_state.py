"""The last outcome of each declared job, and the input it last succeeded on.

APScheduler's in-memory store answers "when does this run next", and forgets
it at every exit. This table answers "what happened last time", and is the
only scheduler state that survives a restart: one row per job id, overwritten
on every firing — the latest outcome, not a history.

Three things read it:

* **Catch-up and due-ness.** ``last_finished_at`` (or ``declared_at``, for a
  job that has never run) is what a cron firing missed while the runtime was
  down, a resumed interval, and an ``every`` job are measured from — APScheduler
  starts each run with an empty store, so it knows none of the three.
* **The watermark.** A job declared with ``watermark=`` reports a cheap
  version of its input (a max ``updated_at``, a file's mtime). A firing whose
  watermark equals the one recorded at the job's last *success* is skipped:
  nothing changed, so there is nothing to redo. A failure never records a
  success watermark, so the next firing retries.
* **Diagnosis.** ``last_error`` and ``consecutive_failures`` say why a job has
  stopped working without searching a week of logs.

The table lives in the scheduler's own ``scheduler-jobs.db``, not ``cairnly.db``:
it is written through plain synchronous SQLite on the scheduler's own loop, and it is
not the runtime's Alembic-managed data. It is written at start (new
declarations) and when a job runs — never by the every-minute due checks,
which only read it.
Each call opens and *closes* its own connection — ``sqlite3``'s context
manager commits but never closes, and a leaked handle on Windows blocks the
next rename of the file.
"""

from __future__ import annotations

import os
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from local_runtime.scheduler.log import scheduler_logger

logger = scheduler_logger(__name__)

#: ``last_status`` values. ``unchanged`` is a firing skipped because its
#: watermark matched the last success's.
STATUS_RUNNING = "running"
STATUS_SUCCEEDED = "succeeded"
STATUS_FAILED = "failed"
STATUS_UNCHANGED = "unchanged"
#: Failed attempts a job may make before it falls back to its normal cadence.
#: Codex's ``DEFAULT_RETRY_REMAINING``.
DEFAULT_RETRY_BUDGET = 3
#: Where APScheduler's SQLAlchemy store kept schedules in this file, before
#: they moved to memory. Dropped when the store opens.
LEGACY_APSCHEDULER_TABLE = "apscheduler_jobs"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS scheduler_job_state (
    job_id TEXT PRIMARY KEY,
    last_status TEXT,
    last_started_at TEXT,
    last_finished_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    last_attempts INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    input_watermark TEXT,
    last_success_watermark TEXT,
    declared_at TEXT,
    retry_at TEXT,
    retry_remaining INTEGER
)
"""

#: Columns added after the table first shipped, for files created before them.
_ADDED_COLUMNS = {"declared_at": "TEXT", "retry_at": "TEXT", "retry_remaining": "INTEGER"}

_COLUMNS = (
    "job_id",
    "declared_at",
    "last_status",
    "last_started_at",
    "last_finished_at",
    "last_success_at",
    "last_error",
    "last_attempts",
    "consecutive_failures",
    "input_watermark",
    "last_success_watermark",
    "retry_at",
    "retry_remaining",
)


@dataclass(frozen=True)
class JobState:
    """One job's row. Timestamps are UTC; watermarks are stored as text."""

    job_id: str
    #: When a start first saw this id declared. The anchor for catch-up until
    #: the job has finished once.
    declared_at: datetime | None = None
    last_status: str | None = None
    last_started_at: datetime | None = None
    last_finished_at: datetime | None = None
    last_success_at: datetime | None = None
    last_error: str | None = None
    last_attempts: int | None = None
    consecutive_failures: int = 0
    #: What the job's watermark read at the start of its latest firing.
    input_watermark: str | None = None
    #: The ``input_watermark`` of its latest successful firing.
    last_success_watermark: str | None = None
    #: After a failure: when an ``every`` job may try again (``None`` for cron
    #: and interval jobs, whose schedule is the retry).
    retry_at: datetime | None = None
    #: Failed attempts left before the job falls back to its normal cadence.
    #: Spent on failure, refilled on success and when an exhausted job runs again.
    retry_remaining: int | None = None


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _parse(value: object) -> datetime | None:
    """A stored timestamp, always in UTC, or ``None`` for one that cannot be
    read. Every value this module writes carries its offset, but the file can
    be edited by hand ("2026-01-01 00:00:00"): a naive time compared with now
    raises on every due-check, so one is taken as UTC, and garbage as "never",
    which makes the job due and has its next record rewrite the row."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _int(value: object) -> int | None:
    if not isinstance(value, int | float | str | bytes):
        return None
    try:
        return int(value)
    except ValueError:
        return None


class JobStateStore:
    """Synchronous access to ``scheduler_job_state``. Called on the scheduler's
    own loop, where a short blocking read or write holds up nothing else; never
    from the runtime's loop once it is serving chats."""

    def __init__(self, path: Path) -> None:
        self.path = path
        try:
            self._open()
        except sqlite3.OperationalError:
            raise  # locked, unwritable, no such folder: not corruption
        except sqlite3.DatabaseError as exc:
            # "file is not a database", "database disk image is malformed".
            # Left in place it fails every start the same way, and with no UI
            # nobody learns why maintenance stopped. It holds only last
            # outcomes, so it is set aside and a fresh one started: each job
            # then counts as never run.
            self._set_aside(exc)
            self._open()

    def _set_aside(self, error: sqlite3.DatabaseError) -> None:
        aside = self.path.with_name(self.path.name + ".corrupt")
        os.replace(self.path, aside)  # one copy kept: a second replaces the first
        for suffix in ("-journal", "-wal", "-shm"):
            self.path.with_name(self.path.name + suffix).unlink(missing_ok=True)
        logger.warning(
            "scheduler_state_file_corrupt", path=str(self.path), set_aside=str(aside), error=str(error)
        )

    def _open(self) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(_SCHEMA)
            # APScheduler kept its schedules in this file until they moved to
            # memory. Nothing reads that table now; drop it rather than leave
            # stale next-run times beside the real state.
            conn.execute(f"DROP TABLE IF EXISTS {LEGACY_APSCHEDULER_TABLE}")
            present = {row[1] for row in conn.execute("PRAGMA table_info(scheduler_job_state)")}
            for column, kind in _ADDED_COLUMNS.items():
                if column not in present:
                    conn.execute(f"ALTER TABLE scheduler_job_state ADD COLUMN {column} {kind}")

    def _connect(self) -> sqlite3.Connection:
        # Calls can overlap across threads (a run on a frozen loop finishing
        # while its replacement records, or a test reading from the runtime's
        # loop); wait out the other's lock rather than fail a bookkeeping write.
        return sqlite3.connect(self.path, timeout=5.0)

    def get(self, job_id: str) -> JobState | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                f"SELECT {', '.join(_COLUMNS)} FROM scheduler_job_state WHERE job_id = ?",
                (job_id,),
            ).fetchone()
        return _to_state(row) if row else None

    def all(self) -> list[JobState]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                f"SELECT {', '.join(_COLUMNS)} FROM scheduler_job_state ORDER BY job_id"
            ).fetchall()
        return [_to_state(row) for row in rows]

    def ensure_declared(self, job_ids: frozenset[str]) -> None:
        """Give each id a row with ``declared_at``, keeping an existing one's.
        A job first seen today is not "missed" for yesterday."""
        now = _now()
        with closing(self._connect()) as conn, conn:
            conn.executemany(
                """
                INSERT INTO scheduler_job_state (job_id, declared_at) VALUES (?, ?)
                ON CONFLICT(job_id) DO UPDATE SET
                    declared_at = COALESCE(scheduler_job_state.declared_at, excluded.declared_at)
                """,
                [(job_id, now) for job_id in sorted(job_ids)],
            )

    def record_started(
        self, job_id: str, *, watermark: str | None, retry_budget: int = DEFAULT_RETRY_BUDGET
    ) -> None:
        # A run that starts with the budget spent has been let back in (its
        # period passed, or its input changed): it gets a fresh budget.
        self._execute(
            """
            INSERT INTO scheduler_job_state (
                job_id, last_status, last_started_at, input_watermark, retry_remaining
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET
                last_status = excluded.last_status,
                last_started_at = excluded.last_started_at,
                input_watermark = excluded.input_watermark,
                retry_remaining = CASE
                    WHEN scheduler_job_state.retry_remaining IS NULL
                      OR scheduler_job_state.retry_remaining <= 0
                    THEN excluded.retry_remaining
                    ELSE scheduler_job_state.retry_remaining
                END
            """,
            (job_id, STATUS_RUNNING, _now(), watermark, retry_budget),
        )

    def record_succeeded(
        self,
        job_id: str,
        *,
        attempts: int,
        watermark: str | None,
        retry_budget: int = DEFAULT_RETRY_BUDGET,
    ) -> None:
        # The watermark read *before* the run, not after: input that changed
        # while the job was working is newer than what it processed, so the
        # next firing must not mistake it for done.
        now = _now()
        self._execute(
            """
            INSERT INTO scheduler_job_state (
                job_id, last_status, last_finished_at, last_success_at, last_error,
                last_attempts, consecutive_failures, input_watermark, last_success_watermark,
                retry_at, retry_remaining
            ) VALUES (?, ?, ?, ?, NULL, ?, 0, ?, ?, NULL, ?)
            ON CONFLICT(job_id) DO UPDATE SET
                last_status = excluded.last_status,
                last_finished_at = excluded.last_finished_at,
                last_success_at = excluded.last_success_at,
                last_error = NULL,
                last_attempts = excluded.last_attempts,
                consecutive_failures = 0,
                input_watermark = excluded.input_watermark,
                last_success_watermark = excluded.last_success_watermark,
                retry_at = NULL,
                retry_remaining = excluded.retry_remaining
            """,
            (job_id, STATUS_SUCCEEDED, now, now, attempts, watermark, watermark, retry_budget),
        )

    def record_failed(
        self,
        job_id: str,
        *,
        attempts: int,
        error: str,
        retry_at: datetime | None = None,
        retry_budget: int = DEFAULT_RETRY_BUDGET,
    ) -> int:
        """Record a failure: spend one retry (never below zero) and set when
        the job may try again. Returns the retries left."""
        with closing(self._connect()) as conn, conn:
            (remaining,) = conn.execute(
                """
                INSERT INTO scheduler_job_state (
                    job_id, last_status, last_finished_at, last_error, last_attempts,
                    consecutive_failures, retry_at, retry_remaining
                ) VALUES (?, ?, ?, ?, ?, 1, ?, max(? - 1, 0))
                ON CONFLICT(job_id) DO UPDATE SET
                    last_status = excluded.last_status,
                    last_finished_at = excluded.last_finished_at,
                    last_error = excluded.last_error,
                    last_attempts = excluded.last_attempts,
                    consecutive_failures = scheduler_job_state.consecutive_failures + 1,
                    retry_at = excluded.retry_at,
                    retry_remaining = max(COALESCE(scheduler_job_state.retry_remaining, ?) - 1, 0)
                RETURNING retry_remaining
                """,
                (
                    job_id,
                    STATUS_FAILED,
                    _now(),
                    error,
                    attempts,
                    retry_at.isoformat() if retry_at else None,
                    retry_budget,
                    retry_budget,
                ),
            ).fetchone()
        return int(remaining)

    def record_unchanged(
        self, job_id: str, *, watermark: str, retry_budget: int = DEFAULT_RETRY_BUDGET
    ) -> None:
        # Not a new success: last_success_* stay as they are, so they keep
        # meaning "the last time this job did work". But the job is healthy
        # again, so an earlier failure's error, backoff and count are cleared:
        # this row is where someone looks to see why a job stopped working.
        self._execute(
            """
            INSERT INTO scheduler_job_state (
                job_id, last_status, last_finished_at, input_watermark, retry_remaining
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET
                last_status = excluded.last_status,
                last_finished_at = excluded.last_finished_at,
                input_watermark = excluded.input_watermark,
                last_error = NULL,
                retry_at = NULL,
                consecutive_failures = 0,
                retry_remaining = excluded.retry_remaining
            """,
            (job_id, STATUS_UNCHANGED, _now(), watermark, retry_budget),
        )

    def remove_except(self, keep: frozenset[str]) -> list[str]:
        """Drop rows for ids nobody declares any more; returns what went."""
        with closing(self._connect()) as conn, conn:
            stale = [
                job_id
                for (job_id,) in conn.execute("SELECT job_id FROM scheduler_job_state")
                if job_id not in keep
            ]
            conn.executemany(
                "DELETE FROM scheduler_job_state WHERE job_id = ?", [(job_id,) for job_id in stale]
            )
        return stale

    def _execute(self, sql: str, params: tuple[object, ...]) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(sql, params)


def _to_state(row: tuple[object, ...]) -> JobState:
    # The store writes TEXT columns from strings or None.
    values: dict[str, Any] = dict(zip(_COLUMNS, row, strict=True))
    return JobState(
        job_id=str(values["job_id"]),
        declared_at=_parse(values["declared_at"]),
        last_status=values["last_status"],
        last_started_at=_parse(values["last_started_at"]),
        last_finished_at=_parse(values["last_finished_at"]),
        last_success_at=_parse(values["last_success_at"]),
        last_error=values["last_error"],
        last_attempts=_int(values["last_attempts"]),
        consecutive_failures=_int(values["consecutive_failures"]) or 0,
        input_watermark=values["input_watermark"],
        last_success_watermark=values["last_success_watermark"],
        retry_at=_parse(values["retry_at"]),
        retry_remaining=_int(values["retry_remaining"]),
    )
