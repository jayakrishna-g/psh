# Application scheduler

Status: implemented (facade + first adopter). Based on the *Application
Scheduler Design* proposal, 23 September 2026.

One `AppScheduler` facade over APScheduler 3.x. Feature modules declare
recurring jobs with typed decorators. The scheduler has its own asyncio event
loop, on one thread, away from the loop that serves chats; due jobs run on it
as async tasks, one at a time, each with a time limit. There is no thread
pool and no thread per job. APScheduler computes cron and interval times from
an in-memory store; each job's last outcome is persisted in its own SQLite
table; Tenacity retries transient failures inside a single firing. The
runtime owns exactly one scheduler.

## Contract

```python
from local_runtime.scheduler import RetryableTaskError, scheduler

@scheduler.cron(id="billing.reconcile", hour=1, minute=0,
                max_attempts=3, retry_min_wait=2, retry_max_wait=30)
def reconcile_billing() -> None:
    ...

@scheduler.interval(id="email.flush", seconds=30)
def flush_email_queue() -> None:
    ...

@scheduler.every(id="memory.dream", period=timedelta(days=1),
                 when=runtime_is_idle, watermark=latest_chat_update,
                 timeout=timedelta(minutes=30))
async def dream() -> None:
    ...
```

Three shapes, for three kinds of work:

| Decorator | Means | Use it for |
| --- | --- | --- |
| `cron` | at a clock time, in the user's timezone | work tied to the calendar |
| `interval` | every N, counted from the last finish | steady cadence while it matters that the gap is even |
| `every` | about once per period, whenever convenient | maintenance: pruning, consolidation, sweeps |

**Services and context.** A job — and its `when` and `watermark` — may
declare the runtime services it needs exactly as an event handler does, and
a `JobContext` for itself:

```python
from local_runtime.event_bus.providers import get_session_manager
from local_runtime.scheduler import Depends, JobContext, scheduler

def runtime_is_idle(manager=Depends(get_session_manager)) -> bool:
    # Runs on the scheduler's loop: a read of in-memory state, safe from any thread.
    return not manager.has_streaming_agents()

@scheduler.every(id="memory.dream", period=timedelta(days=1), when=runtime_is_idle)
async def dream(ctx: JobContext, manager=Depends(get_session_manager)) -> None:
    since = ctx.previous.last_success_at if ctx.previous else None
    rows = await ctx.on_runtime(manager.load_recent(since), timeout=30)  # a runtime-loop service
    ...
```

`main.py` passes `RuntimeEventApp.dependency_overrides` itself to
`scheduler.configure(dependency_overrides=...)`, so every provider wired for
event handlers serves jobs too; tests set entries on
`scheduler.dependency_overrides`. Services resolve once per firing, before
`record_started`, so `ctx.previous` is the last run's outcome. An unwired
provider fails the run (recorded, with its error) rather than the import.
Nothing else can fill a parameter: a plain required argument, a `Depends()`
without a provider or a positional-only service is refused at declaration.
`JobContext` and `Annotated[..., Depends(...)]` annotations are evaluated in
the job's module, so their names must be importable at runtime.

Decorators require a stable, unique id and a function, `async def` or plain
(the same goes for `when`, watermarks and providers), whose only required
parameters are services and a `JobContext`. Which to write:

- **`async def`** for work that waits: network calls, an LLM, anything with
  an async client. It is awaited on the scheduler's loop and can be cancelled
  at its time limit, wherever it is waiting.
- **A plain function** for work that blocks by nature: deleting files,
  SQLite. Python has no truly async file or SQLite I/O (`aiosqlite` and
  `aiofiles` use threads underneath), so wrapping it in `async def` would
  only hide the blocking. It is called inside its task, and holds up nothing
  but the scheduler's own loop.

A job that needs a service bound to the *runtime's* loop (the async database
engine, the socket) calls it with `await ctx.on_runtime(coro, timeout=…)`,
which runs that one coroutine on the runtime's loop and awaits the result
(`ctx.run_on_runtime` is the blocking form, for plain functions). Every
decorator takes `timeout=` (default 10 minutes).
They return the function unchanged, so calling it directly runs it once with
no scheduler and no retry policy involved. APScheduler's own methods
(`add_job`, `get_job`, `pause_job`, `resume_job`, `reschedule_job`, …) remain
available through the facade for cron and interval jobs; a job added that way
runs outside the queue, time limit and retry policy, and is removed as an
orphan at the next start.

## Decisions

**Async tasks on the scheduler's own event loop, one at a time.** Jobs must
never cost a chat anything, and the runtime will carry ten or more of them.
Two designs were measured and dropped, on Windows:

- *Tasks on the runtime's loop.* An `async def` job that made one blocking
  call froze every chat for its full duration (991 ms for a 1 s call), and
  today's maintenance jobs block by nature: log pruning took 0.59 s on a real
  install. Offloading the blocking part with `asyncio.to_thread` puts it on
  the pool the rest of the runtime shares (52 call sites): with 10 jobs of
  3 s each, a 1 ms chat-style call waited **2.8 s** on an 8-thread pool.
- *A thread per run.* It kept chats safe, but a stuck run could only be
  abandoned, never stopped, and each run cost a thread.

So the scheduler gets **one thread running its own asyncio loop**
(`zod-scheduler`). Everything is on that loop: APScheduler (its asyncio
form), the tick, the due checks, reading and writing `scheduler_job_state`,
the queue, and the jobs, each a task named `zod-scheduler-job:<id>`. No
thread pool, no thread per job. Due jobs queue, most overdue first, and run
**one at a time**, so ten jobs due together run in sequence and never compete
with each other for the disk, `zod.db`'s write lock or an LLM's rate limit.
A firing for a job already queued or running folds into it. A slow or
blocking job holds up only this loop; a job holding the GIL with pure-Python
CPU work on another thread moved the runtime loop's worst delay from 13 ms to
30 ms. The runtime's loop only signals the scheduler (`nudge()` posts to its
loop and returns at once); metrics come back with `call_soon_threadsafe`,
because the event bus is not thread-safe.

**Every run has a time limit** (`timeout=`, default 10 min), enforced three
ways, by what the run is doing when it expires:

- *Awaiting* (the normal case for an `async def` job, and for a retry wait):
  the task is cancelled. It stops where it was waiting, nothing is left
  behind, and the run is recorded as failed (`JobTimeoutError`,
  `scheduler_job_timed_out`). This is why jobs are tasks.
- *Ignoring its cancellation*: after a 5 s grace the task is abandoned. It
  records nothing more, and the queue moves on.
- *Stuck in a blocking call*: nothing on the scheduler's loop can run, not
  even the cancellation. A watchdog, a timer on the runtime's loop that does
  no I/O, sees a run past its limit on a loop that no longer answers,
  abandons that loop's thread and starts a fresh loop on a new one; the queue
  carries over. The frozen thread is a daemon, ends when its call returns,
  and holds whatever it held until then.

A frozen loop is observed, not inferred. At every look the watchdog posts a
numbered beat to the scheduler's loop and checks whether the previous one was
run; only a loop that left its beat unanswered is frozen. Inferred from the
clock alone ("past its limit and not cancelled"), a healthy loop looked
frozen whenever the clock jumped: after a simulated one-hour jump, as when a
laptop wakes, an awaiting job was logged as blocking, its session replaced
and the job left running for 59 s. An overdue run on a loop that answers is
only woken, and the loop cancels it itself. Beats are counted, not timed, so
the check cannot be fooled by the same jump.

An abandoned run starts no more work: not the task, if the limit fell during
a slow watermark or `when`, and no further attempt. A run is either finished
(its outcome recorded) or abandoned, decided under one lock, so a timeout
never overwrites an outcome just recorded. An abandoned job is never started
again while its old run is alive. With two abandoned runs still alive
(`MAX_STUCK_RUNS`) the scheduler stops starting jobs and logs
`scheduler_stalled`, then `scheduler_resumed` when one ends.

Shutdown cancels an awaiting job with the loop. It does not wait for a loop
frozen by a blocking job: that thread is left behind, carried as stuck across
an in-process restart, and the stop path ends the process. The limit is
measured on the monotonic clock, which on some platforms includes time the
machine slept: a run caught by a long sleep can be recorded as timed out on
wake (cancelled by its own loop, not abandoned), and is retried as usual.

**The runtime's loop never waits for the scheduler.** The watchdog takes a
run's lock without blocking: the run holds it across its SQLite writes, and a
held lock means the run is recording, so its loop is alive and the next
watchdog tick looks again. `configure()` opens the state file, `start()` waits
(up to 30 s, then `scheduler_slow_to_start`) for the scheduler's thread to
catch up and `shutdown()` waits for it to end, so none of the three is ever
called on the runtime's loop: `scheduler/startup.py` runs them on a thread of
its own (see "The runtime never waits for the scheduler to start").

**A slow start never reads as a start.** Past the 30 s wait, `start()` logs
`scheduler_slow_to_start` and returns without logging `scheduler_started`: it
does not know yet. The session reports its own outcome when it gets there,
`scheduler_started` (`late=true`) or, if it fails with nobody left to raise
to, `scheduler_start_failed` at error level, after which the scheduler reads
as not running.

**A bad row or a failing pass is contained.** The state file can be edited by
hand. A timestamp without an offset is read as UTC and an unreadable value as
"never ran", which makes the job due and has its next record rewrite the row.
A row that cannot be read at all (the file briefly locked) is different: it
says nothing about when the job last ran, so it means "not now", and a later
check reads it. Read as "never ran", a job that had finished moments ago ran
again whenever the read failed.
A job whose due-check or catch-up raises is logged
(`scheduler_job_check_failed`, `scheduler_job_catch_up_failed`) and skipped;
the others are still checked and the start still succeeds. If a whole pass of
the scheduler's loop raises, it waits 5 s, doubling to 60 s while passes keep
failing, instead of retrying at once: a pass that raised before moving its
next tick on used to spin, logging thousands of tracebacks a second.

**A state file that cannot be opened or written is contained too.** A corrupt
file ("file is not a database") is renamed to `scheduler-jobs.db.corrupt` and
a fresh one started, with `scheduler_state_file_corrupt` logged: left in place
it would fail every start the same way, and it holds only last outcomes. A
locked or unwritable file is not corruption and is left alone. If a finished
run's outcome cannot be written (a full disk, a read-only file) the table
still says the job is due, so an `every` job is held in memory until its
period has passed, or its `retry_after` after a failure
(`scheduler_job_outcome_unrecorded`); otherwise a daily job would run at every
check, exactly when the disk is full. A last finish more than 5 minutes in the
future (a clock set back, a hand edit) is not believed: the job is due.

**A start that fails is tried again.** What stops a start is usually over in
seconds (the state file locked by an antivirus scan, or by an older runtime
version still shutting down), and a runtime lives for weeks, so giving up at
the first failure cost weeks of maintenance for a few seconds of bad luck.
`scheduler/startup.py` keeps trying: after 60 s, doubling to a cap of 15
minutes, until it works (`scheduler_recovered`) or the runtime stops. Each
failure logs `scheduler_unavailable` with `retry_in_seconds`.

**The runtime never waits for the scheduler to start.** The first attempt is a
background task like the retries: runtime startup hands it over and carries
on. Awaited inline, a state file locked for a few seconds kept the runtime
from serving for 7 to 14 s, in exactly the failure this section expects.
Attempts run on a daemon thread of their own, not in `asyncio.to_thread`'s
pool: that pool is shared with chat persistence and is joined when the loop
closes, so one start stuck on a locked file held the runtime's exit for the
30 s it stayed stuck. A stop gives an attempt in flight 5 s; one that takes
longer undoes its own start when it finishes.

**A run cancelled from outside is a failed run.** A cancelled
`ctx.on_runtime` call, or an awaited task that was cancelled, ends a run with
a `CancelledError` the scheduler never asked for. Nothing recorded it, so the
row still said "due" and a daily job ran at every check, with no trace in the
table, the logs or the metrics. It is now recorded like any failure
(`scheduler_job_failed`, `error_type=CancelledError`): it spends a retry and
sets `retry_at`. A run cancelled by the scheduler's own shutdown is still not
a failure; the job is simply due again at the next start.

**One bad schedule does not stop the others.** A cron field APScheduler would
refuse (`hour=25`) fails the declaration, at import, like a bad parameter
does: checked only when jobs were added at start, it failed the whole start
and no job ran. Nothing declared is now expected to be refused at start; if
APScheduler refuses a job anyway, it is logged (`scheduler_job_not_scheduled`)
and only that job is left out.

**A session that fails says so.** The session the watchdog starts in place of
a frozen one has nobody waiting for it, so it reports its own start like a
slow one does, `scheduler_start_failed` included. It does not prune again, and
the prune at the first start is guarded (`scheduler_prune_failed`): one
locked-file error there no longer fails the start. A job that raises
`SystemExit` (it called `sys.exit()`) is a failed run like any other; asyncio
would otherwise let it through the task and end the scheduler's thread.

**A session that dies is started again.** Once a start had been reported as
successful nothing restarted the scheduler: a slow start that failed after
`start()` stopped waiting, a loop that ended, or a replacement that could not
start left the runtime without maintenance until its next restart. The
watchdog now also looks for that: no session, or one whose thread has ended,
while the scheduler is meant to be running (between `start()` and
`shutdown()`). It starts one (`scheduler_session_died`), at once the first
time, then 5 s apart doubling to 5 minutes while sessions keep dying. The
watchdog's starts are decided under the lock `shutdown()` takes, so one can
no longer begin after the scheduler was shut down. This needs the runtime's
loop: without one there is no watchdog timer.

**A host zone that cannot be found does not stop the scheduler.** With no
user timezone the host's is used, through `tzlocal`. That lookup raises on
some machines (conflicting zone files, a `TZ` value it does not know, some
Windows zones), which failed `configure()` on every retry. The scheduler now
resolves the zone itself and, when it cannot, runs at the host's current UTC
offset, as `brief/timezone.py` does, logging `scheduler_timezone_unresolved`
(`timezone_source=host_offset`). That fallback does not follow DST.

**A startup grace.** No job runs in the first 2 minutes after `start()`,
while the runtime connects MCP servers and the user opens chats; jobs that
fall due meanwhile (including catch-up) queue and run in sequence after it.

**Code owns the definition.** Each start re-registers every declared id with
`replace_existing=True`. A pause or reschedule made at runtime is temporary
unless the source changes with it.

**Declarations reach APScheduler at start, not at import.** APScheduler fixes
a trigger's timezone when the job is added. Adding at import time — before
`configure()` names the user's zone — fixed every cron job to UTC: "03:15"
fired at 11:15 in Shanghai. The decorators record a declaration; `start()`
adds them all after `configure()`. A declaration made after start (a module
imported late) is added at once, already in the configured zone.

**One timezone, the runtime's.** Every cron and interval job runs in the zone
`configure()` is given: `settings.user_timezone`, the same value the Daily
Brief and the agent's sense of "now" use, else the host's. `cron()` and
`interval()` take no `timezone` of their own: there is one answer to "what
time is it for this user", and a job that disagreed with the rest of the
runtime would only be wrong. It also removes the one way a job could carry a
zone the machine does not know. Known gap, shared with the rest of the
runtime and not fixed here: the zone is read when the runtime starts, so a
user who travels keeps the old one until the runtime restarts.

**A missed firing runs once, late — never not at all.** Three ways a firing
went missing, all fixed the same way, by measuring from the job's last
recorded finish in `scheduler_job_state` rather than from APScheduler's
next-run time:

- *Asleep.* The runtime is alive but the machine slept past 03:15. There is
  no misfire deadline (`misfire_grace_time=None`): on wake the job runs, once
  (`coalesce`). A 15-minute window skipped it every night the lid was shut.
  APScheduler sleeps until its next firing in one timed wait, which may not
  count time the machine slept, so the scheduler's tick wakes it every minute:
  a slept-through firing runs at most one tick after wake.
- *Down.* `replace_existing=True` recomputes each job's next run from *now*
  at every start, forgetting a firing that fell due while nothing ran. At
  start, for each cron job, the first firing after its last finish — or after
  `declared_at`, for a job that has never finished — is computed from its
  trigger; if that is already past, the job runs now, once.
- *Restarted.* An interval counted from boot never fires on a runtime
  restarted more often than its period. At start, an interval job's next run
  is its last finish plus the interval (now, if that has passed).

A job first declared today is not "missed" for yesterday: `declared_at` is
written on the job's first start, and anchors catch-up until its first finish.

**`every` is due-ness, not a schedule.** `every` jobs are not APScheduler
jobs. The scheduler thread's tick (the shortest `check_every` declared, 1 min
by default) checks all of them in one read of the state table, and queues a
job when `period` has passed since its last finish — or `retry_after`
(default: the shorter of the period and one hour) since a *failed* one. A due
time less than one tick away counts as due on the tick (only there: a nudge
waits for the real due time): otherwise the run lands a tick after it,
finishes a moment past that tick, and a daily job slips one tick later every
day. The run re-checks, then evaluates `when` on the scheduler's loop — not
the runtime's — so a `when` (like a provider) must only read runtime state
that is safe to read from another thread, such as a flag or a count; anything
more goes through `ctx.on_runtime`. One that raises keeps the job waiting,
and one slower than 50 ms is logged, since it holds up the queue. A skip for unchanged input counts as a
finish, so the watermark is read once per period, not once a minute. Nothing
is tied to a clock time, so sleep, shutdown and restarts delay an `every` job
but never lose one — the pattern Claude Code and Codex use for their own
maintenance.

**Named signals also trigger the check.** An `every` job lists the runtime
moments that should check it early, `wake_on=` (default: `turn_finished`).
`scheduler.nudge(signal)` wakes the scheduler thread to check, now, only the
jobs that named that signal; `local_runtime/scheduler/events_router.py` maps facts to
signals, one router per source domain:

| Signal | Fact | Why |
| --- | --- | --- |
| `turn_finished` | chat lifecycle `PERSIST_SUCCEEDED` | the turn is written and the chat idle; Codex checks its memory jobs on each turn the same way |
| `network_online` | network `transitioned` to `ONLINE` | work that needs the gateway can go now |
| `auth_restored` | auth `transitioned` to `AUTHENTICATED` | work that needs the user's session can go now |

The check still decides, so a signal never runs a job early and never
skips a failed job's `retry_at`. Cron and interval jobs are untouched; each signal is debounced on its own (5 s); a declared or nudged
signal outside `SIGNALS` is refused. The one-minute tick stays as the
fallback for a runtime nobody is using. The routers do not use `SagaDedup`:
its `(domain, scope)` key is shared with the network and auth sagas, which
would then skip the fact.

**A retry budget, as Codex keeps one.** Every failure spends one of
`retry_remaining` (default 3, Codex's `DEFAULT_RETRY_REMAINING`) and, for an
`every` job, sets `retry_at = now + retry_after`. While retries remain the
job is due again at `retry_at`; with the budget spent it waits out its full
`period` — unless its watermark moves first, which (as in Codex) lets it run
at once. The run that follows a spent budget, and every success, refills it.
A cron or interval job records the same fields but its schedule is the
retry, so `retry_at` stays empty. One deliberate softening: Codex leaves an
exhausted per-chat job alone until its input changes; a job here falls back
to its period, because most maintenance has no watermark to change.

**Reporting: database, logs and metrics, never the UI.** The same three
places Codex writes a failure to:

- **Database:** the job's row — `last_status` (`running` / `succeeded` /
  `failed` / `unchanged`), `last_error`, `retry_at`, `retry_remaining`,
  `consecutive_failures`.
- **Logs:** `scheduler_job_started` / `_retry` / `_finished` / `_failed` /
  `_skipped`, plus `scheduler_job_retry_exhausted` (warning) when the budget
  runs out and `scheduler_job_retry_budget_reset` when new input refills it.
  They go to **`scheduler.log`**, beside `runtime.log` in the instance's log
  folder: a feature log (`runtime/log_files.py`, MR !809), capped and kept
  per start like `runtime.log`, and listed in Settings → Logs. Every line the
  scheduler's modules write goes there (`scheduler/log.py`,
  `scheduler_logger`), and so does every line written on the scheduler's
  thread: a job's own, its `when` condition's and its watermark's, through
  whatever logger, because the thread binds `log_file=scheduler` in its
  context (`route_this_thread`). A service a job reaches with
  `ctx.on_runtime` inherits that context, so its lines for the job go there
  too. The module loggers are assembled per call, not bound at import:
  `log_files.feature_log()` binds at once, and at module level would keep
  the processors of before `configure_runtime_logging()`. Before the app sets
  the log folder (CLI commands, tests) the lines stay in `runtime.log`, with
  `log_file=scheduler` showing.
- **Metrics:** a `zod.scheduler.job` counter tagged `status` (started /
  succeeded / failed / unchanged) and a `zod.scheduler.job.e2e_ms`
  histogram, both tagged `job_id` — the shape of Codex's
  `codex.memory.phase1`. They go to the `SchedulerMetrics` sink passed to
  `configure(metrics=...)`; a broken sink never fails a job. The runtime
  may not start hosted telemetry itself (`main.py`), so `main.py` passes
  `SchedulerMetricsPublisher` (`scheduler/metrics.py`), which forwards **one
  sample per finished run** — the duration of a succeeded or failed run, or
  the counter of an unchanged skip — as a `scheduler.metric` fact on the
  runtime bus, broadcast over Socket.IO as `scheduler_metric`. The desktop
  (`zod-runtime-bindings` socket → the renderer's stream registry →
  `SchedulerMetricsCapture` in `main.tsx`, main window only) captures it in
  PostHog as one `scheduler_job_run` event, snake_case like the app's other
  events, with `job_id`, `status`, `duration_ms` (when the run has one) and
  `runtime_scope` (local or SSH). The renderer allowlists those fields and
  values (`schedulerMetricCapture`), since a remote runtime can send
  anything. With no desktop connected, samples are not delivered. Volume is
  one event per run per connected desktop; sampling can wait until a job
  runs often enough to need it.

**APScheduler's store is in memory; only outcomes are persisted.** Every
start re-adds each job from code with `replace_existing`, and catch-up works
from `scheduler_job_state`, so a persisted schedule was overwritten before
anything read it. Persisting it still cost a synchronous SQLite write on the
event loop at every firing, including each `every` job's one-minute check.
Measured on Windows at realistic spacing, that write took a median of 32 ms
(90th percentile 39 ms, worst 0.9 s when antivirus held the file), with every
chat stalled meanwhile, plus about 1,440 journal-file create/delete cycles a
day per `every` job. The in-memory store takes 0.02 ms and never touches
disk. The state table is written only at start and when a job runs, on the
scheduler's own loop; a due check only reads it. An existing file's old
`apscheduler_jobs` table is dropped when the state store opens.

A cron or interval firing runs one top-level coroutine,
`_enqueue_firing(job_id)`, which only queues the id (a coroutine, so
APScheduler runs it as a task on the scheduler's loop, not in an executor
thread); the scheduler runs the job through `run_registered` (`run_if_due`
for `every` jobs), so the retry and bookkeeping wrapper is the same for
every job.

**A job with no declaration is removed at start**, after an error-level log
(one added through the `add_job` passthrough), and so is the state row of an
id nobody declares any more.

**Retry only `RetryableTaskError`.** Anything else fails on the first attempt:
retrying an unclassified failure repeats a side effect nobody agreed was safe.
The final exception is logged and recorded, and the scheduler moves on to
the next job. A crash during backoff loses the attempt — nothing keeps an
attempt in flight, so tasks with external side effects need their own
idempotency.

**The last outcome, not a history.** APScheduler's store answers "when does
this run next"; `scheduler_job_state` answers "what happened last time". One
row per job id, overwritten on every firing: `last_status`
(`running` / `succeeded` / `failed` / `unchanged`), `last_started_at`,
`last_finished_at`, `last_success_at`, `last_error`, `last_attempts`,
`consecutive_failures`, `input_watermark`, `last_success_watermark`,
`declared_at`, `retry_at`, `retry_remaining`. Each
attempt still goes to the structured log (`scheduler_job_started` / `_retry` /
`_finished` / `_failed` / `_skipped`). A durable history table can come later
if audit needs it. The table sits in `scheduler-jobs.db`, written with plain `sqlite3` (open, write, *close* per call), and rows for ids
nobody declares are dropped at start with the orphaned jobs, so a later job
reusing an id cannot inherit a success it never earned. A failed bookkeeping
write is logged and never fails the job.

**Watermarks skip unchanged work.** A declaration may pass `watermark=`, a
plain zero-argument function returning a cheap version of the job's input: a max `updated_at`, a row count, a file's mtime. Before running,
`run_registered` reads it; if it equals `last_success_watermark`, the firing
is recorded as `unchanged` and skipped. The rules, taken from Codex's memory
jobs (`input_watermark` / `last_success_watermark` on its `jobs` table):

- The watermark is read *before* the work and recorded as the success
  watermark, so input that lands mid-run is newer and the next firing redoes it.
- A failure never records a success watermark, so the next firing retries even
  when the input is unchanged.
- A watermark that raises, or returns `None`, means "unknown": the job runs.
  Skipping is an optimisation; a declared job is safe to run on schedule.
- A skip leaves `last_success_at` alone, so it keeps meaning "last did work".

**No `once` decorator.** Re-registering a completed one-off on every restart
would run it again. That needs durable completion state first.

**One process.** The runners share the module's registry, state store and
services, so the runtime starts one scheduler and the desktop never starts a
second; `start()` refuses while another is running.

**Three threads touch that state**, so what they share is guarded. The
registry is written and iterated under one lock (a module imported after start
declares its job from the importing thread, while the tick iterates on the
scheduler's thread and a nudge on the runtime's). One run of a job at a time
holds for every way a run starts: the scheduler, `run_if_due` and a direct
`run_registered` call take the same claim, and a call that finds the job
running logs `scheduler_job_skipped` and returns. Metric samples are recorded
on the scheduler's thread: with the runtime's `loop` they are delivered on that
loop; without it the sink is called on the scheduler's thread and must be
thread-safe (`scheduler_configured` logs `metrics_delivery`).

## Defaults

| Setting | Value | Reason |
| --- | --- | --- |
| Timezone | the user's timezone, else the host's (via `tzlocal`, DST-aware) | Cron fields mean local clock time to the person reading them. Only the desktop passes a user timezone; a runtime started any other way must not run "03:15" in UTC. |
| Jobs at a time | 1 | Due jobs run in sequence, most overdue first, as tasks on the scheduler's own loop; never on the runtime's loop or its shared pool. |
| `timeout` | 10 min | An awaiting run is cancelled; one that cannot be is abandoned. Either way it is recorded as failed and the next job starts. |
| Cancel grace | 5 s | How long a cancelled run has to unwind before it is abandoned. |
| Watchdog | every 5 s, 5 s past the limit | Notices a job stuck in a blocking call, which freezes the scheduler's loop, and replaces the loop. |
| Loop error back-off | 5 s, doubling to 60 s | A pass of the scheduler's loop that raised would raise again at once; it waits instead of spinning. |
| Startup grace | 2 min | Nothing runs while the runtime starts and the user opens chats. |
| Stuck runs before stalling | 2 | Past this, something is systematically hanging; starting more would pile them up. |
| `coalesce` | True | A firing for a job already queued or running folds into it; a backlog after downtime is one run. |
| `misfire_grace_time` | none (no limit) | A firing the machine slept through runs on wake, however late. A job may set seconds to opt into a deadline. |
| `max_attempts` | 1 | No implicit retries of side effects. |
| `every`: `check_every` | 1 min | The tick is the shortest declared: how soon a due job is noticed; also bounds how long it waits after wake. |
| `every`: `retry_after` | min(period, 1 h) | A daily job that failed on a transient error should not wait a day. |
| `every`: `retry_budget` | 3 | Codex's `DEFAULT_RETRY_REMAINING`; then back to the period. |
| `every`: `wake_on` | `turn_finished` | The moment a chat goes idle is when maintenance should run. |

## Deviations from the proposal

1. **Jobs are async tasks on the scheduler's own loop, one at a time.** The
   proposal runs synchronous functions on APScheduler's executor. Here
   APScheduler only computes times and queues ids; a `zod-scheduler` thread
   runs its own asyncio loop, and jobs (`async def` or plain) run on it as
   tasks, in sequence, each with a time limit (see *Decisions*). Services
   bound to the runtime's loop are reached through `JobContext.on_runtime`.
2. **The job store is in memory, not SQLite.** The proposal persists
   APScheduler's schedules; here they are rebuilt from code at every start and
   only `scheduler_job_state` is persisted (see *Decisions*). That table has
   its own file (`scheduler-jobs.db` in the data dir), not `zod.db`: it is
   written synchronously on the scheduler's loop, which would contend for the
   write lock with the async engine serving chats, and it stays out of the
   Alembic chain.
3. **Timezone defaults to the user's** (`settings.user_timezone`) rather than
   always UTC. When it is unset, blank or unknown, the scheduler uses the
   host's own zone, as the rest of the runtime reads an unset
   `user_timezone`; `scheduler_configured` logs the zone and whether it came
   from the user or the host. No job can name a different one.

## Adopting it

`local_runtime/runtime/housekeeping.py` is the first adopter: it prunes
runtime logs older than 14 days at 03:15, and still does on a machine that
was asleep or shut down at 03:15. A job that deletes files must pin its
reach: pruning touches only log-named files (`*.log`, `*.ndjson`, numbered
rotations) one level under the fixed `<log root>/runtime`, never the live
instance, never through a symlink or a Windows directory junction (which
`lstat` reports as a plain directory and anyone can create) — never
`runtime_logs_dir().parent`, which a `ZOD_RUNTIME_LOG_DIR` override can turn
into the user's home directory (`tests/runtime/test_housekeeping.py`). An
instance with any file written in the last 14 days is in use and is left
alone entirely, old files included: that protects another running runtime,
and this one when it logs under a directory the job cannot name (a
user-scoped runtime logs under its user's id). A running instance keeps its
own logs bounded by rotation. New maintenance work should usually prefer
`every` — "about once a day, when idle" is what pruning, consolidation and
sweeps actually need — and keep `cron` for work that means a clock time.

The second adopter is such an `every` job: `runtime.db_maintenance` runs
`PRAGMA optimize` and `wal_checkpoint(TRUNCATE)` on `zod.db` about once a
week, when no chat is starting, running or saving a turn (`when=no_turn_running`,
re-checked as each turn finishes). Nothing else maintains that database, and SQLite never
shrinks a write-ahead log on its own; on a real install the log was 3.4 MB
beside a 176 KB database. It uses its own short-lived connection and changes
no application data (`PRAGMA optimize` may rewrite SQLite's own statistics).
Another connection holding the log makes the checkpoint fail, so the
retry budget brings it back within the hour instead of a week later
(`tests/runtime/test_db_maintenance.py`). Its `settings` and session manager
come through `Depends(get_runtime_settings)` and `Depends(get_session_manager)`,
overridden in `main.py` like every other event-handler provider. Its busy
timeout is 1 s, not the runtime's 5 s: while the checkpoint waits for a
reader, SQLite holds back every new write, a chat's save included.
Another `every` job, `runtime.db_backup_pruning` (`persistence/sql/backup_retention.py`,
daily), deletes `zod.db` backups. Migration, rebuild and chat recovery each
copy the database before changing it and never remove the copy, so the data
folder grew by a database-sized file per migrating release (31 on one beta
install). It keeps the newest three of each kind whatever their age and
deletes the rest once they are 30 days old, by both the timestamp in the name
and the mtime. Like log pruning, its reach is pinned: only the three producers'
exact name shapes beside the live database, never a `.bak.raw` salvage bundle
of a database too damaged to back up, never through a symlink
(`tests/persistence/test_backup_retention.py` builds its names with the real
producers, so a renamed backup format fails there first).
Another `every` job, `runtime.version_pruning` (`runtime/version_retention.py`,
weekly), removes old runtime installs. Each desktop release stages its own
runtime under `<runtime home>/versions/<version>/` — about 25,000 files and
half a gigabyte — and nothing removed the previous ones: 107 on one beta
install, some 55 GB. It keeps the version it runs from and the one used most
recently before it (by the registry record the desktop rewrites at each
launch, because version numbers collide across branches), and removes the
rest; the desktop stages a removed version again if it is ever needed. Its
reach is pinned harder than log pruning's, since it deletes whole trees:

- it acts only when the runtime itself runs from `versions/<version>/`; from
  source or anywhere else it cannot tell which version is in use and removes
  nothing;
- only real directories directly under `versions/` (and `runtime-bin-cache/`)
  named exactly like a version — never `toolchain/versions`, a symlink, a
  junction, a file, or a name it does not recognise;
- never a version a live runtime still points at (`instances/*/runtime.lock`),
  nor one a running process's executable lies in (macOS and Linux rename a
  version in use, so a missing lock must not be all that protects it);
- a version is renamed aside before anything in it is deleted, so one in use
  (which Windows will not rename) is skipped whole, never half-deleted, and an
  interrupted delete, in either folder, is finished by the next run, which
  also drops the version's registry record. The delete never follows a
  symlink or junction out of the tree.

A version takes 10-25 seconds to delete (measured on real installs), so one
run spends at most 10 minutes deleting (`PRUNE_BUDGET`, with a 20-minute time
limit), about 25-55 versions, instead of holding the job queue. The budget is
checked between files, not only between versions, so one slow tree (an
antivirus scan, a cold disk) stops at the budget and is finished next run. It
is a plain function on purpose: it blocks only the scheduler's loop, and
always ends well inside its time limit, so the watchdog never mistakes it for
a stuck run. The binary cache goes first, so a backlog of installs cannot
starve it, then installs least recently used first. Every run logs
`runtime_version_prune_complete` with `removed`, `cache_removed`,
`left_for_next_run` and `pending_deletes`. Weekly keeps up with releases, which add one version each; a large
existing backlog clears over a few weekly runs
(`tests/runtime/test_version_retention.py`).
Another `every` job, `scratchpad.pruning` (`scratchpad/retention.py`, daily), deletes
the harness's terminal-output logs. A foreground `execute` whose output
outgrows the inline result spills the rest to
`<chat>/scratchpad/work/terminal-output-<id>.log`, and every background shell
writes its transcript there; nothing removed them, and until
`SPILL_LOG_MAX_BYTES` (64 MiB) was introduced alongside this job nothing
bounded them either — one install held 686 MB in 198 files, 672 MB of it from
a single command.

These logs are not disposable, which is what shapes the rules. A spilled tool
result ends with "Full output saved to: `<path>`", and that result is
persisted in the Chat transcript, so the path outlives the turn, the session
and a restart: a Chat reopened weeks later can still send the model to read
it. A log is therefore removable only when all three hold, and only the first
is about the file itself:

- the **Chat** has gone quiet — nothing written to `meta.json` or a
  `segment-*.jsonl` within 14 days. A Chat still in use keeps every one of
  its logs, however old the files are. A Chat prepared and never saved has no
  transcript, so its own files (not its directories, whose mtimes move
  whenever anything is added or removed) answer for it;
- the **log** has gone quiet — a background shell can still be appending
  inside an otherwise silent Chat, and a spill may be open right now;
- **no agent is loaded** for that Chat (`chat_agents.active_chat_ids()`),
  which is stricter than the job's own `when=nothing_streaming`.

The cost of the window: a Chat left alone for more than 14 days and then
reopened still quotes the path of a log that is gone; the model finds the file
missing and can only say the output is no longer kept. The same holds for a
Chat that went quiet while waiting for an approval.

Its reach is pinned like the others': only names matching
`terminal-output-<id>.log` directly under `chats/<chat>/scratchpad/work`,
reached through two fixed directory levels rather than a walk, never a
subdirectory's contents and never through a symlink or junction. The rest of
`work/` is what the agent itself wrote there — a PDF, a screenshot, a script —
and is never a candidate (`tests/scratchpad/test_retention.py`).

Work that only needs to tick while the runtime is up (the chat idle sweep, the
background-task poll, the workspace TTL sweep) already has
`local_runtime/runtime/periodic.py` and does not need moving.

A task module must be imported before `scheduler.start()`, which happens in
`main.py`'s lifespan; imports are what register the declarations.
