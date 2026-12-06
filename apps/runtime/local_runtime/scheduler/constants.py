"""Tunables, signal names and metric names the scheduler's parts share."""

from __future__ import annotations

from datetime import timedelta

#: How late a firing may still start. ``None`` is APScheduler's "no limit": a
#: laptop asleep at 03:15 runs the 03:15 job when it wakes at 08:00, once
#: (``coalesce``). A finite window would skip it, every night the lid is shut.
DEFAULT_MISFIRE_GRACE_TIME: int | None = None
#: The file that holds ``scheduler_job_state``. Its own SQLite file, not the
#: runtime database: it is written synchronously from the scheduler's thread,
#: which would contend for ``cairnly.db``'s write lock with the async engine
#: serving chats, and it stays out of the Alembic chain. (The name dates from
#: when APScheduler's schedules were kept here too.)
JOB_STORE_FILENAME = "scheduler-jobs.db"
#: How often the scheduler checks whether ``every`` jobs are due (the tick is
#: the shortest ``check_every`` declared). Also bounds how long a job due
#: during sleep waits after wake.
DEFAULT_CHECK_EVERY = timedelta(minutes=1)
#: How soon an ``every`` job retries after a failure, at most. A daily job
#: that fails on a transient error should not wait a day for its next try.
MAX_DEFAULT_RETRY_AFTER = timedelta(hours=1)
#: Nudges closer together than this collapse into one: a burst of turns
#: finishing across chats needs one due-check, not one per turn.
NUDGE_MIN_INTERVAL = timedelta(seconds=5)
#: A ``when`` condition holds up the job queue while it runs, so one slower
#: than this is logged by name.
SLOW_CONDITION_SECONDS = 0.05
#: How long one run may take before it is cancelled and recorded as failed.
#: Generous for maintenance; a job that needs longer says so with ``timeout=``.
DEFAULT_JOB_TIMEOUT = timedelta(minutes=10)
#: No job starts this soon after :meth:`AppScheduler.start`: the runtime is
#: connecting MCP servers and the user is opening chats. Jobs due meanwhile
#: queue and run in sequence after it.
DEFAULT_STARTUP_GRACE = timedelta(minutes=2)
#: Abandoned runs still alive at which the scheduler stops starting jobs. Each
#: holds something nobody can stop; past this, something is systematically
#: hanging, and starting more would only pile them up.
MAX_STUCK_RUNS = 2
#: How long a cancelled run gets to unwind before it is abandoned: a task
#: that swallows its cancellation must not hold up the queue.
CANCEL_GRACE_SECONDS = 5.0
#: How often the watchdog (on the runtime's loop) looks for a run that is past
#: its time limit with the scheduler's loop unable to cancel it, and how far
#: past the limit it must be: the sign of a job stuck in a blocking call.
WATCHDOG_INTERVAL_SECONDS = 5.0
WATCHDOG_MARGIN_SECONDS = 5.0
#: How long after the watchdog starts a session in place of one that died
#: before it may start another; doubled each time, up to the cap, while
#: sessions keep dying. The first replacement is started at once.
REVIVE_BACKOFF_SECONDS = 5.0
MAX_REVIVE_BACKOFF_SECONDS = 5 * 60.0
#: How long the scheduler's loop waits after a pass that raised, doubling up
#: to the cap while passes keep failing. Whatever broke one pass will usually
#: break the next: retried at once it logs thousands of tracebacks a second.
LOOP_ERROR_BACKOFF_SECONDS = 5.0
MAX_LOOP_ERROR_BACKOFF_SECONDS = 60.0
#: How long :meth:`AppScheduler.start` waits for the scheduler's thread to
#: finish catch-up before it carries on without the answer.
START_READY_TIMEOUT_SECONDS = 30.0
#: A last finish this far in the future is not believed: the clock was set
#: back, or the row was edited. Smaller steps (a time sync) are left alone,
#: so they cannot run a job twice.
CLOCK_SKEW_TOLERANCE = timedelta(minutes=5)
#: How long :meth:`JobContext.run_on_runtime` waits for the runtime's loop.
DEFAULT_RUN_ON_RUNTIME_TIMEOUT = 30.0
#: The scheduler's thread; each run is a task named ``cairnly-scheduler-job:<id>``.
SCHEDULER_THREAD_NAME = "cairnly-scheduler"

#: Runtime moments an ``every`` job can ask to be checked on (``wake_on=``),
#: besides its tick. ``scheduler/events_router.py`` maps each to the fact
#: that signals it.
TURN_FINISHED = "turn_finished"  # a chat turn was persisted; the chat is idle
NETWORK_ONLINE = "network_online"  # connectivity came back
AUTH_RESTORED = "auth_restored"  # the user is signed in again
SIGNALS = frozenset({TURN_FINISHED, NETWORK_ONLINE, AUTH_RESTORED})

#: Metric names, shaped like Codex's ``codex.memory.phase1`` family: one
#: counter tagged ``status`` (started / succeeded / failed / unchanged) and
#: one duration histogram, both tagged ``job_id``.
METRIC_JOB_RUNS = "cairnly.scheduler.job"
METRIC_JOB_E2E_MS = "cairnly.scheduler.job.e2e_ms"
