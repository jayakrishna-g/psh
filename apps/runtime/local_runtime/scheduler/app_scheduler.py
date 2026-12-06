"""AppScheduler — declared jobs run as async tasks on the scheduler's own loop.

Recurring background work in this runtime is declared next to the code that
owns it::

    from local_runtime.scheduler import RetryableTaskError, scheduler

    @scheduler.cron(id="runtime.log_pruning", hour=3, minute=15)
    def prune_logs() -> None:
        ...

    @scheduler.interval(id="email.flush", seconds=30)
    async def flush_email_queue() -> None:
        ...

    @scheduler.every(id="memory.dream", period=timedelta(days=1), when=runtime_is_idle)
    async def dream() -> None:
        ...

See ``docs/design/application-scheduler.md`` for the design this implements.
The shape worth knowing here:

* **Its own event loop, on one thread.** A ``cairnly-scheduler`` thread runs an
  asyncio loop that is the scheduler's alone: APScheduler, the tick, the due
  checks, the job-state table and the jobs themselves. There is no thread
  pool and no thread per job. The runtime's loop, which serves chats, only
  hands it signals (:meth:`AppScheduler.nudge`) and gets metrics back through
  ``call_soon_threadsafe``.
* **Jobs are tasks on that loop.** A job may be ``async def`` (awaited) or a
  plain function (called inside its task). Either way a slow or blocking job
  holds up only the scheduler, never a chat. Python has no truly async file
  or SQLite I/O, so maintenance that deletes files or runs SQLite is honest
  as a plain function here; ``async def`` suits work that waits on the network.
* **One job at a time.** Due jobs queue, most overdue first, and run in
  sequence. Nothing runs during the first :data:`DEFAULT_STARTUP_GRACE` after
  start, while the runtime connects and the user opens chats.
* **Every run has a time limit** (``timeout=``, default
  :data:`DEFAULT_JOB_TIMEOUT`). A run past it is cancelled, which stops an
  awaiting job cleanly, and recorded as failed. A job stuck in a *blocking*
  call cannot be cancelled and freezes the scheduler's loop with it; a
  watchdog on the runtime's loop notices, abandons that loop's thread (a
  daemon thread, which never holds up shutdown) and starts a fresh one. With
  :data:`MAX_STUCK_RUNS` abandoned runs still alive, the scheduler stops
  starting jobs and logs ``scheduler_stalled`` until one of them ends.
* **Code owns the definition.** APScheduler computes cron and interval times
  (timezone, DST, misfires) from an in-memory store rebuilt from code at every
  start; a firing only queues the job. ``every`` jobs are not APScheduler
  jobs: one tick checks all of them together against the state table. What
  must survive a restart lives in :mod:`~local_runtime.scheduler.job_state`.
* **A missed firing runs once, late.** There is no misfire deadline: a firing
  the machine slept through runs on wake, and a firing the runtime was down
  for runs at the next start (measured against the job's last recorded
  finish). A firing for a job already queued or running folds into it.
* **Retries are per firing.** Tenacity retries a call that raises
  :class:`RetryableTaskError`; anything else fails immediately, because a
  retry of an unknown failure is a second side effect nobody asked for. An
  ``every`` job's ``retry_at``, kept in the state table, brings a failed job
  back later.
* **One process.** The runners share one registry and state
  (:mod:`~local_runtime.scheduler.shared`), so the runtime owns exactly one
  scheduler and the desktop never starts a second; :meth:`AppScheduler.start`
  refuses while another is running.
* **The last outcome is kept, not a history.** Every firing overwrites the
  job's row in :mod:`~local_runtime.scheduler.job_state`: last success, last
  error, consecutive failures and the input watermark. A job declared with
  ``watermark=`` is skipped when its input has not changed since its last
  success.

Deliberately absent, per the design: dynamic payloads, a result API, durable
execution history and a ``once`` decorator (re-registering a finished one-off
on every boot would run it again).

Where the parts live: :class:`AppScheduler` composes ``declarations.py``,
``lifecycle.py`` and ``watchdog.py`` over ``scheduler_base.py``; a session
(``session.py``) runs jobs through ``runner.py``; module state is in
``shared.py``, tunables in ``constants.py`` and types in ``contracts.py``.
"""

from __future__ import annotations

from collections.abc import Callable, MutableMapping
from typing import Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from local_runtime.scheduler import shared
from local_runtime.scheduler.declarations import AppSchedulerDeclarations
from local_runtime.scheduler.job_state import JobState
from local_runtime.scheduler.lifecycle import AppSchedulerLifecycle
from local_runtime.scheduler.watchdog import AppSchedulerWatchdog


class AppScheduler(
    AppSchedulerDeclarations,
    AppSchedulerLifecycle,
    AppSchedulerWatchdog,
):
    """The runtime's scheduler: a ``cairnly-scheduler`` thread running its own
    asyncio loop, on which APScheduler computes cron and interval times, a
    tick checks ``every`` jobs, and due jobs run as tasks, one at a time.

    APScheduler's own controls stay available (:meth:`get_job`,
    :meth:`pause_job`, :meth:`reschedule_job`, …) for cron and interval jobs.
    Jobs added through :meth:`add_job` directly run outside this module's
    queue, time limit and retry policy, and are removed as orphans at the
    next start.
    """

    # ── job state ────────────────────────────────────────────────────────

    def job_state(self, job_id: str) -> JobState | None:
        """The job's last recorded outcome, or ``None`` if the scheduler is not
        configured or has never seen the id.

        A single-row synchronous SQLite read on the calling thread: from the
        runtime's loop, call it through ``asyncio.to_thread``, since a
        contended ``scheduler-jobs.db`` can hold it for up to 5 s."""
        return shared._state_store.get(job_id) if shared._state_store is not None else None

    def job_states(self) -> list[JobState]:
        """Every job's last recorded outcome. A synchronous SQLite read, like
        :meth:`job_state`: from the runtime's loop, use ``asyncio.to_thread``."""
        return shared._state_store.all() if shared._state_store is not None else []

    @property
    def stalled(self) -> bool:
        """Whether stuck runs have stopped the scheduler starting jobs."""
        return self._stalled

    # ── APScheduler passthrough ──────────────────────────────────────────

    @property
    def running(self) -> bool:
        session = self._session
        return session is not None and session.thread.is_alive()

    @property
    def dependency_overrides(self) -> MutableMapping[Callable[..., Any], Callable[..., Any]]:
        """Provider → replacement for jobs' ``Depends`` services (the mapping
        :meth:`configure` was given, else the scheduler's own). Tests set
        entries here the way they do on ``RuntimeEventApp``."""
        return shared._dependency_overrides

    @property
    def apscheduler(self) -> AsyncIOScheduler:
        """The underlying scheduler, for anything this facade does not wrap."""
        return self._scheduler

    def __getattr__(self, name: str) -> Any:
        # add_job, get_job, get_jobs, remove_job, pause_job, resume_job,
        # reschedule_job, modify_job, print_jobs… all keep working for cron
        # and interval jobs. A job added this way runs whatever callable it
        # was given, outside the queue.
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self._scheduler, name)


#: The runtime's one scheduler. Import this, never construct another: the
#: module state assumes a single owner.
scheduler = AppScheduler()
