"""The AppScheduler contract: declare with a decorator, run through one store."""

from __future__ import annotations

import asyncio
import sqlite3
import threading
import time
from contextlib import asynccontextmanager, closing
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Annotated

import pytest
from apscheduler.jobstores.memory import MemoryJobStore
from local_runtime.scheduler import Depends
from local_runtime.scheduler import app_scheduler as module
from local_runtime.scheduler import constants as constants_module
from local_runtime.scheduler import contracts as contracts_module
from local_runtime.scheduler import job_state as job_state_module
from local_runtime.scheduler import lifecycle as lifecycle_module
from local_runtime.scheduler import runner as runner_module
from local_runtime.scheduler import scheduler_base as base_module
from local_runtime.scheduler import session as session_module
from local_runtime.scheduler import shared as shared_module
from local_runtime.scheduler import watchdog as watchdog_module
from local_runtime.scheduler.app_scheduler import AppScheduler
from local_runtime.scheduler.contracts import RetryableTaskError, TaskRegistrationError, TaskSpec
from local_runtime.scheduler.job_context import JobContext
from local_runtime.scheduler.job_state import JobStateStore
from local_runtime.scheduler.runner import run_if_due, run_registered
from tests.runtime._deadlines import budget


@pytest.fixture
def registry(monkeypatch) -> dict[str, TaskSpec]:
    """The declaration registry, emptied around each test.

    It is module state on purpose -- a run takes only an id, and this is what
    turns an id back into a function -- so tests must not leak into each other.
    The startup grace is off: a test's jobs run as soon as they are due.
    """
    monkeypatch.setattr(base_module, "DEFAULT_STARTUP_GRACE", timedelta(0))
    monkeypatch.setattr(lifecycle_module, "DEFAULT_STARTUP_GRACE", timedelta(0))
    # Tests that hang a job on purpose: let the watchdog and the cancel
    # grace act in a fraction of a second.
    monkeypatch.setattr(watchdog_module, "WATCHDOG_INTERVAL_SECONDS", 0.05)
    monkeypatch.setattr(watchdog_module, "WATCHDOG_MARGIN_SECONDS", 0.15)
    monkeypatch.setattr(session_module, "CANCEL_GRACE_SECONDS", 0.3)
    monkeypatch.setattr(lifecycle_module, "CANCEL_GRACE_SECONDS", 0.3)
    saved_loop = shared_module._loop
    shared_module._loop = None
    saved = dict(shared_module._registry)
    saved_store = shared_module._state_store
    saved_overrides = shared_module._dependency_overrides
    saved_metrics = shared_module._metrics
    shared_module._registry.clear()
    shared_module._state_store = None
    shared_module._running.clear()
    shared_module._holds.clear()
    shared_module._dependency_overrides = {}
    saved_active = shared_module._active
    shared_module._active = None
    yield shared_module._registry
    shared_module._registry.clear()
    shared_module._registry.update(saved)
    shared_module._state_store = saved_store
    shared_module._running.clear()
    shared_module._holds.clear()
    shared_module._dependency_overrides = saved_overrides
    shared_module._metrics = saved_metrics
    shared_module._active = saved_active
    shared_module._loop = saved_loop


@pytest.fixture
def sched(registry) -> AppScheduler:
    return AppScheduler()


@asynccontextmanager
async def running(sched: AppScheduler, tmp_path):
    """A configured, started scheduler, its thread stopped on exit, so a
    restart test's next scheduler never shares the store with a live one."""
    sched.configure(data_dir=tmp_path)
    sched.start()
    try:
        yield sched
    finally:
        sched.shutdown()


# ── declaration ──────────────────────────────────────────────────────────


def test_a_declared_function_is_returned_unchanged(sched, registry):
    """Calling it directly still runs it once, with no scheduler in the way."""
    calls: list[str] = []

    @sched.cron(id="billing.reconcile", hour=1, minute=0)
    def reconcile() -> None:
        calls.append("ran")

    reconcile()

    assert calls == ["ran"]
    assert registry["billing.reconcile"].func is reconcile


async def test_the_job_persists_the_id_not_the_function(sched, tmp_path):
    @sched.interval(id="email.flush", seconds=30)
    def flush() -> None: ...

    async with running(sched, tmp_path):
        job = sched.get_job("email.flush")
        # A firing only queues the id; the scheduler thread runs the job.
        assert job.func is runner_module._enqueue_firing
        assert tuple(job.args) == ("email.flush",)
        assert job.id == "email.flush"


async def test_one_job_at_a_time_and_a_backlog_collapses(sched, tmp_path):
    @sched.interval(id="email.flush", seconds=30)
    def flush() -> None: ...

    async with running(sched, tmp_path):
        job = sched.get_job("email.flush")
        assert job.max_instances == 1
        assert job.coalesce is True
        # No deadline: a firing slept through runs late, once, on wake.
        assert job.misfire_grace_time is None


def test_a_duplicate_id_is_refused(sched):
    @sched.cron(id="billing.reconcile", hour=1)
    def first() -> None: ...

    with pytest.raises(TaskRegistrationError, match="already declared"):

        @sched.cron(id="billing.reconcile", hour=2)
        def second() -> None: ...


def test_a_task_that_needs_arguments_is_refused(sched):
    """Nothing supplies arguments at fire time: the store keeps an id."""
    with pytest.raises(TaskRegistrationError, match="take no arguments"):

        @sched.cron(id="bad.args", hour=1)
        def needs_input(payload: str) -> None: ...


async def test_an_optional_argument_is_fine(sched, tmp_path):
    @sched.cron(id="ok.args", hour=1)
    def has_default(limit: int = 10) -> None: ...

    async with running(sched, tmp_path):
        assert sched.get_job("ok.args") is not None


@pytest.mark.parametrize(
    "kwargs, match",
    [
        ({"id": "  ", "hour": 1}, "non-empty id"),
        ({"id": "x", "hour": 1, "max_attempts": 0}, "at least 1"),
        ({"id": "x", "hour": 1, "retry_min_wait": 5, "retry_max_wait": 1}, "retry_min_wait"),
    ],
)
def test_bad_policy_is_refused_at_declaration(sched, kwargs, match):
    with pytest.raises(TaskRegistrationError, match=match):
        sched.cron(**kwargs)(lambda: None)


def test_an_interval_needs_a_period(sched):
    with pytest.raises(TaskRegistrationError, match="non-zero period"):

        @sched.interval(id="no.period")
        def never() -> None: ...


# ── execution and retries ────────────────────────────────────────────────


async def test_a_run_is_a_task_on_the_schedulers_own_loop(sched, tmp_path):
    """Never the runtime's loop or its shared thread pool: one thread, the
    scheduler's, and no thread per job."""
    seen: list[tuple[str, str, bool]] = []
    runtime_loop = asyncio.get_running_loop()

    @sched.every(id="sync.task", period=timedelta(days=1), check_every=timedelta(seconds=0.1))
    def plain() -> None:
        seen.append((threading.current_thread().name, asyncio.current_task().get_name(),
                     asyncio.get_running_loop() is runtime_loop))

    @sched.every(id="async.task", period=timedelta(days=1), check_every=timedelta(seconds=0.1))
    async def coroutine() -> None:
        await asyncio.sleep(0)
        seen.append((threading.current_thread().name, asyncio.current_task().get_name(),
                     asyncio.get_running_loop() is runtime_loop))

    async with running(sched, tmp_path):
        await _wait_for(lambda: len(seen) == 2)
        names = sorted(t.name for t in threading.enumerate() if "scheduler" in t.name.lower())

    assert sorted(seen) == [
        ("zod-scheduler", "zod-scheduler-job:async.task", False),
        ("zod-scheduler", "zod-scheduler-job:sync.task", False),
    ]
    assert names == ["zod-scheduler"]  # no pool, no thread per job


async def test_async_tasks_conditions_and_watermarks_are_awaited(sched, tmp_path):
    ran: list[str] = []

    async def budget_left() -> bool:
        await asyncio.sleep(0)
        return True

    async def latest() -> str:
        await asyncio.sleep(0)
        return "2026-09-24T10:00:00"

    @sched.every(id="dream", period=timedelta(days=1), when=budget_left, watermark=latest)
    async def dream() -> None:
        await asyncio.sleep(0)
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")
    assert ran == ["ran"]

    await run_registered("dream")  # same watermark: skipped
    assert ran == ["ran"]


async def test_an_async_when_can_hold_the_job(sched, tmp_path):
    ran: list[str] = []

    async def budget_left() -> bool:
        await asyncio.sleep(0)
        return False

    @sched.every(id="dream", period=timedelta(days=1), when=budget_left)
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")

    assert ran == []


async def test_a_transient_failure_succeeds_on_a_later_attempt(sched, registry):
    attempts: list[int] = []

    @sched.cron(id="flaky", hour=1, max_attempts=3, retry_min_wait=0, retry_max_wait=0)
    def flaky() -> None:
        attempts.append(1)
        if len(attempts) < 3:
            raise RetryableTaskError("not yet")

    await run_registered("flaky")

    assert len(attempts) == 3


async def test_an_unexpected_failure_runs_once(sched, registry):
    """Only RetryableTaskError asks for another go; retrying anything else
    would repeat a side effect nobody classified as safe."""
    attempts: list[int] = []

    @sched.cron(id="broken", hour=1, max_attempts=5, retry_min_wait=0, retry_max_wait=0)
    def broken() -> None:
        attempts.append(1)
        raise ValueError("bad config")

    with pytest.raises(ValueError, match="bad config"):
        await run_registered("broken")

    assert len(attempts) == 1


async def test_exhausted_retries_surface_the_task_error(sched, registry):
    @sched.cron(id="always", hour=1, max_attempts=2, retry_min_wait=0, retry_max_wait=0)
    def always() -> None:
        raise RetryableTaskError("still failing")

    with pytest.raises(RetryableTaskError, match="still failing"):
        await run_registered("always")


async def test_no_implicit_retries(sched, registry):
    attempts: list[int] = []

    @sched.cron(id="default.policy", hour=1)
    def once() -> None:
        attempts.append(1)
        raise RetryableTaskError("nope")

    with pytest.raises(RetryableTaskError):
        await run_registered("default.policy")

    assert len(attempts) == 1


# ── job state and watermarks ─────────────────────────────────────────────


def _configured(sched: AppScheduler, tmp_path) -> AppScheduler:
    """Configured but not started: enough for run_registered to record."""
    sched.configure(data_dir=tmp_path)
    return sched


async def test_a_success_is_recorded(sched, tmp_path):
    @sched.cron(id="ok.job", hour=1)
    def ok() -> None: ...

    _configured(sched, tmp_path)
    await run_registered("ok.job")

    state = sched.job_state("ok.job")
    assert state is not None
    assert state.last_status == "succeeded"
    assert state.last_success_at is not None
    assert state.last_attempts == 1
    assert state.consecutive_failures == 0
    assert state.last_error is None


async def test_failures_count_up_and_a_success_resets_them(sched, tmp_path):
    fail = [True]

    @sched.cron(id="wobbly", hour=1)
    def wobbly() -> None:
        if fail[0]:
            raise ValueError("disk full")

    _configured(sched, tmp_path)
    for _ in range(2):
        with pytest.raises(ValueError):
            await run_registered("wobbly")

    state = sched.job_state("wobbly")
    assert state.last_status == "failed"
    assert state.consecutive_failures == 2
    assert state.last_error == "ValueError: disk full"
    assert state.last_success_at is None

    fail[0] = False
    await run_registered("wobbly")

    state = sched.job_state("wobbly")
    assert state.last_status == "succeeded"
    assert state.consecutive_failures == 0
    assert state.last_error is None


async def test_an_unchanged_watermark_skips_the_work(sched, tmp_path):
    ran: list[str] = []

    @sched.cron(id="digest", hour=1, watermark=lambda: 42)
    def digest() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_registered("digest")
    first = sched.job_state("digest")
    await run_registered("digest")
    second = sched.job_state("digest")

    assert ran == ["ran"]
    assert second.last_status == "unchanged"
    assert second.last_success_watermark == "42"
    # A skip is not a new success: last_success_at still means "last did work".
    assert second.last_success_at == first.last_success_at


async def test_a_new_watermark_runs_again(sched, tmp_path):
    ran: list[str] = []
    version = [1]

    @sched.cron(id="digest", hour=1, watermark=lambda: version[0])
    def digest() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_registered("digest")
    version[0] = 2
    await run_registered("digest")

    assert ran == ["ran", "ran"]
    assert sched.job_state("digest").last_success_watermark == "2"


async def test_a_failure_does_not_mark_the_input_done(sched, tmp_path):
    """Same watermark after a failure: the next firing retries the work."""
    attempts: list[int] = []

    @sched.cron(id="digest", hour=1, watermark=lambda: "v1")
    def digest() -> None:
        attempts.append(1)
        if len(attempts) == 1:
            raise ValueError("gateway down")

    _configured(sched, tmp_path)
    with pytest.raises(ValueError):
        await run_registered("digest")
    await run_registered("digest")

    assert len(attempts) == 2
    state = sched.job_state("digest")
    assert state.last_status == "succeeded"
    assert state.last_success_watermark == "v1"


async def test_the_watermark_is_read_before_the_work(sched, tmp_path):
    """Input that changes while the job runs is newer than what it processed,
    so the next firing must not treat it as done."""
    version = [1]
    ran: list[int] = []

    @sched.cron(id="digest", hour=1, watermark=lambda: version[0])
    def digest() -> None:
        ran.append(version[0])
        version[0] += 1  # new input lands mid-run

    _configured(sched, tmp_path)
    await run_registered("digest")
    await run_registered("digest")

    assert ran == [1, 2]
    assert sched.job_state("digest").last_success_watermark == "2"


async def test_an_unreadable_watermark_runs_the_job(sched, tmp_path):
    """Skipping is an optimisation; a watermark that breaks must not stop work."""
    ran: list[str] = []

    def broken() -> str:
        raise OSError("gone")

    @sched.cron(id="digest", hour=1, watermark=broken)
    def digest() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_registered("digest")
    await run_registered("digest")

    assert ran == ["ran", "ran"]
    assert sched.job_state("digest").input_watermark is None


async def test_a_none_watermark_means_run(sched, tmp_path):
    ran: list[str] = []

    @sched.cron(id="digest", hour=1, watermark=lambda: None)
    def digest() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_registered("digest")
    await run_registered("digest")

    assert ran == ["ran", "ran"]


def test_a_watermark_that_needs_arguments_is_refused(sched):
    with pytest.raises(TaskRegistrationError, match="watermarks take no arguments"):

        @sched.cron(id="bad.watermark", hour=1, watermark=lambda since: since)
        def work() -> None: ...


async def test_without_a_store_a_watermark_never_skips(sched, registry):
    """Nothing configured, nothing remembered: every call does the work."""
    ran: list[str] = []

    @sched.cron(id="digest", hour=1, watermark=lambda: 1)
    def digest() -> None:
        ran.append("ran")

    await run_registered("digest")
    await run_registered("digest")

    assert ran == ["ran", "ran"]
    assert sched.job_state("digest") is None


async def test_job_state_survives_a_restart(tmp_path, registry):
    ran: list[str] = []
    first = AppScheduler()

    @first.cron(id="digest", hour=1, watermark=lambda: "v1")
    def digest() -> None:
        ran.append("ran")

    async with running(first, tmp_path):
        await run_registered("digest")

    shared_module._registry.clear()
    second = AppScheduler()
    # The same declaration, made again by the next process.
    second.cron(id="digest", hour=1, watermark=lambda: "v1")(digest)
    async with running(second, tmp_path):
        await run_registered("digest")
        assert second.job_state("digest").last_success_watermark == "v1"

    assert ran == ["ran"]


async def test_state_for_an_undeclared_job_is_removed(tmp_path, registry):
    """A later job reusing the id must not inherit a success it never earned."""
    old = AppScheduler()

    @old.cron(id="renamed.job", hour=1)
    def before() -> None: ...

    async with running(old, tmp_path):
        await run_registered("renamed.job")
        assert old.job_state("renamed.job") is not None

    shared_module._registry.clear()
    fresh = AppScheduler()
    async with running(fresh, tmp_path):
        assert fresh.job_state("renamed.job") is None


async def test_the_file_holds_only_the_state_table(sched, tmp_path):
    """APScheduler's schedules live in memory; nothing of theirs is on disk."""
    async with running(sched, tmp_path):
        with closing(sqlite3.connect(tmp_path / constants_module.JOB_STORE_FILENAME)) as conn:
            tables = {name for (name,) in conn.execute("SELECT name FROM sqlite_master")}

    assert "scheduler_job_state" in tables
    assert "apscheduler_jobs" not in tables


async def test_an_old_files_apscheduler_table_is_dropped(sched, tmp_path):
    """Files written before the move to memory carried stale next-run times."""
    with closing(sqlite3.connect(tmp_path / constants_module.JOB_STORE_FILENAME)) as conn, conn:
        conn.execute("CREATE TABLE apscheduler_jobs (id TEXT PRIMARY KEY, next_run_time REAL)")
        conn.execute("INSERT INTO apscheduler_jobs VALUES ('runtime.old', 0)")

    async with running(sched, tmp_path):
        with closing(sqlite3.connect(tmp_path / constants_module.JOB_STORE_FILENAME)) as conn:
            tables = {name for (name,) in conn.execute("SELECT name FROM sqlite_master")}

    assert "apscheduler_jobs" not in tables


# ── timezone, sleep and downtime ─────────────────────────────────────────


async def _wait_for(predicate, timeout: float = 5.0) -> None:
    # Stretched on loaded hosts (parallel CI workers), never shortened.
    deadline = time.monotonic() + budget(timeout)
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting for the scheduler")
        await asyncio.sleep(0.02)


async def _wait_recorded(sched: AppScheduler, *job_ids: str) -> None:
    """Wait until each job's run is *recorded* as succeeded, not merely until
    its function ran: the record lands a moment later, and would overwrite a
    state row a test rewrites in between."""
    await _wait_for(
        lambda: all(
            (state := sched.job_state(job_id)) is not None and state.last_status == "succeeded"
            for job_id in job_ids
        )
    )


def _set_state(tmp_path, job_id: str, **columns: datetime | str | None) -> None:
    """Rewrite a job's state row, as if earlier runs had happened then."""
    with closing(sqlite3.connect(tmp_path / constants_module.JOB_STORE_FILENAME)) as conn, conn:
        for column, value in columns.items():
            stored = value.isoformat() if isinstance(value, datetime) else value
            conn.execute(
                f"UPDATE scheduler_job_state SET {column} = ? WHERE job_id = ?", (stored, job_id)
            )


async def test_cron_times_are_in_the_configured_timezone(sched, tmp_path):
    """Declarations wait for start, so "03:15" is 03:15 where the user is."""

    @sched.cron(id="nightly", hour=3, minute=15)
    def nightly() -> None: ...

    sched.configure(data_dir=tmp_path, timezone="Asia/Shanghai")
    sched.start()
    try:
        job = sched.get_job("nightly")
        assert str(job.trigger.timezone) == "Asia/Shanghai"
        assert (job.next_run_time.hour, job.next_run_time.minute) == (3, 15)
        assert job.next_run_time.utcoffset() == timedelta(hours=8)
    finally:
        sched.shutdown(wait=False)


def test_a_job_cannot_name_its_own_timezone(sched, registry):
    """One timezone, the runtime's, for every job: a job that disagreed with
    the rest of the runtime about what time it is would only be wrong."""
    with pytest.raises(TypeError, match="timezone"):
        sched.cron(id="berlin", hour=9, timezone="Europe/Berlin")
    with pytest.raises(TypeError, match="timezone"):
        sched.interval(id="berlin.poll", minutes=5, timezone="Europe/Berlin")

    assert not registry


async def test_every_cron_and_interval_job_runs_in_the_runtimes_timezone(sched, tmp_path):
    @sched.cron(id="nightly", hour=3)
    def nightly() -> None: ...

    @sched.cron(id="weekly", day_of_week="sun", hour=4)
    def weekly() -> None: ...

    @sched.interval(id="poll", minutes=5)
    def poll() -> None: ...

    sched.configure(data_dir=tmp_path, timezone="Asia/Shanghai")
    sched.start()
    try:
        zones = {job.id: str(job.trigger.timezone) for job in sched.get_jobs()}
    finally:
        sched.shutdown(wait=False)

    assert zones == {"nightly": "Asia/Shanghai", "weekly": "Asia/Shanghai", "poll": "Asia/Shanghai"}


async def test_a_job_declared_after_start_gets_the_configured_timezone(sched, tmp_path):
    sched.configure(data_dir=tmp_path, timezone="Asia/Shanghai")
    sched.start()
    try:

        @sched.cron(id="late", hour=3)
        def late() -> None: ...

        assert str(sched.get_job("late").trigger.timezone) == "Asia/Shanghai"
    finally:
        sched.shutdown(wait=False)


async def test_a_firing_hours_late_still_runs(sched, tmp_path):
    """What a laptop asleep at 03:15 sees on wake: the firing is five hours
    overdue. With a misfire deadline it would be skipped; it runs, once."""
    ran: list[str] = []

    @sched.cron(id="nightly", hour=3, minute=15)
    def nightly() -> None:
        ran.append("ran")

    async with running(sched, tmp_path):
        sched.modify_job("nightly", next_run_time=datetime.now(UTC) - timedelta(hours=5))
        await _wait_for(lambda: ran)
        await asyncio.sleep(0.1)

    assert ran == ["ran"]


def _declare_nightly(target: AppScheduler, ran: list[str]) -> None:
    @target.cron(id="nightly", hour=3, minute=15)
    def nightly() -> None:
        ran.append("ran")


async def test_a_cron_firing_missed_while_down_runs_at_start(tmp_path, registry):
    ran: list[str] = []
    first = AppScheduler()
    _declare_nightly(first, ran)
    async with running(first, tmp_path):
        pass

    # The runtime last finished this job two days ago; 03:15 has passed since.
    now = datetime.now(UTC)
    _set_state(
        tmp_path,
        "nightly",
        declared_at=now - timedelta(days=3),
        last_finished_at=now - timedelta(days=2),
    )

    shared_module._registry.clear()
    second = AppScheduler()
    _declare_nightly(second, ran)
    async with running(second, tmp_path):
        await _wait_for(lambda: ran)
        await asyncio.sleep(0.1)
        # Once, then back on the calendar.
        assert second.get_job("nightly").next_run_time > datetime.now(UTC)

    assert ran == ["ran"]


async def test_no_catch_up_when_nothing_was_missed(tmp_path, registry):
    ran: list[str] = []
    first = AppScheduler()
    _declare_nightly(first, ran)
    async with running(first, tmp_path):
        pass

    _set_state(tmp_path, "nightly", last_finished_at=datetime.now(UTC))

    shared_module._registry.clear()
    second = AppScheduler()
    _declare_nightly(second, ran)
    async with running(second, tmp_path):
        await asyncio.sleep(0.2)
        assert second.get_job("nightly").next_run_time > datetime.now(UTC)

    assert ran == []


async def test_a_new_job_is_not_missed_for_the_time_before_it_existed(tmp_path, registry):
    """First start ever: the hour already passed today, but the job did not
    exist then, so there is nothing to catch up."""
    ran: list[str] = []
    passed_hour = (datetime.now(UTC).hour - 1) % 24
    sched = AppScheduler()

    @sched.cron(id="brand.new", hour=passed_hour)
    def brand_new() -> None:
        ran.append("ran")

    async with running(sched, tmp_path):
        await asyncio.sleep(0.2)
        assert sched.job_state("brand.new").declared_at is not None

    assert ran == []


def _declare_daily_interval(target: AppScheduler, ran: list[str]) -> None:
    @target.interval(id="daily.sweep", hours=24)
    def sweep() -> None:
        ran.append("ran")


async def test_an_interval_resumes_its_count_after_a_restart(tmp_path, registry):
    """Counting from boot, a daily interval on a runtime restarted more often
    than daily would never fire. It counts from its last finish instead."""
    ran: list[str] = []
    first = AppScheduler()
    _declare_daily_interval(first, ran)
    async with running(first, tmp_path):
        pass

    _set_state(tmp_path, "daily.sweep", last_finished_at=datetime.now(UTC) - timedelta(hours=23))

    shared_module._registry.clear()
    second = AppScheduler()
    _declare_daily_interval(second, ran)
    async with running(second, tmp_path):
        next_run = second.get_job("daily.sweep").next_run_time

    expected = datetime.now(UTC) + timedelta(hours=1)
    assert abs(next_run - expected) < timedelta(minutes=1)
    assert ran == []


async def test_an_overdue_interval_runs_at_start(tmp_path, registry):
    ran: list[str] = []
    first = AppScheduler()
    _declare_daily_interval(first, ran)
    async with running(first, tmp_path):
        pass

    _set_state(tmp_path, "daily.sweep", last_finished_at=datetime.now(UTC) - timedelta(hours=25))

    shared_module._registry.clear()
    second = AppScheduler()
    _declare_daily_interval(second, ran)
    async with running(second, tmp_path):
        await _wait_for(lambda: ran)

    assert ran == ["ran"]


# ── every ────────────────────────────────────────────────────────────────


async def test_every_jobs_are_checked_by_the_tick_not_apscheduler(sched, tmp_path):
    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None: ...

    async with running(sched, tmp_path):
        assert sched.get_job("dream") is None
        assert sched._tick_seconds() == constants_module.DEFAULT_CHECK_EVERY.total_seconds()


async def test_a_job_that_never_ran_is_due(sched, tmp_path):
    ran: list[str] = []

    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")

    assert ran == ["ran"]


async def test_not_due_again_until_the_period_passes(sched, tmp_path):
    ran: list[str] = []

    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")
    await run_if_due("dream")
    assert ran == ["ran"]

    _set_state(tmp_path, "dream", last_finished_at=datetime.now(UTC) - timedelta(days=1, minutes=1))
    await run_if_due("dream")

    assert ran == ["ran", "ran"]


async def test_a_failure_retries_after_retry_after_not_the_period(sched, tmp_path):
    attempts: list[int] = []

    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None:
        attempts.append(1)
        if len(attempts) == 1:
            raise ValueError("gateway down")

    _configured(sched, tmp_path)
    with pytest.raises(ValueError):
        await run_if_due("dream")
    await run_if_due("dream")  # too soon: the default retry_after is one hour
    assert len(attempts) == 1
    retry_at = sched.job_state("dream").retry_at
    assert abs(retry_at - (datetime.now(UTC) + timedelta(hours=1))) < timedelta(minutes=1)

    _set_state(tmp_path, "dream", retry_at=datetime.now(UTC) - timedelta(seconds=1))
    await run_if_due("dream")

    assert len(attempts) == 2
    assert sched.job_state("dream").last_status == "succeeded"


async def test_an_unchanged_skip_counts_as_a_finish(sched, tmp_path):
    """Otherwise the watermark would be re-read on every check."""
    reads: list[int] = []

    def version() -> int:
        reads.append(1)
        return 7

    @sched.every(id="dream", period=timedelta(days=1), watermark=version)
    def dream() -> None: ...

    _configured(sched, tmp_path)
    await run_if_due("dream")  # runs, records watermark 7
    _set_state(tmp_path, "dream", last_finished_at=datetime.now(UTC) - timedelta(days=2))
    await run_if_due("dream")  # due, but unchanged: skipped
    await run_if_due("dream")  # not due: the skip was a finish

    assert len(reads) == 2
    assert sched.job_state("dream").last_status == "unchanged"


async def test_when_holds_the_job_until_it_is_true(sched, tmp_path):
    ran: list[str] = []
    idle = [False]

    @sched.every(id="dream", period=timedelta(days=1), when=lambda: idle[0])
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")
    assert ran == []
    assert sched.job_state("dream") is None  # a held check records nothing

    idle[0] = True
    await run_if_due("dream")
    assert ran == ["ran"]


async def test_a_broken_when_keeps_the_job_waiting(sched, tmp_path):
    ran: list[str] = []

    def broken() -> bool:
        raise RuntimeError("no registry yet")

    @sched.every(id="dream", period=timedelta(days=1), when=broken)
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")

    assert ran == []


async def test_a_check_during_a_run_does_not_start_another(sched, tmp_path):
    ran: list[str] = []
    release = asyncio.Event()

    @sched.every(id="dream", period=timedelta(seconds=1))
    async def dream() -> None:
        ran.append("ran")
        await release.wait()

    _configured(sched, tmp_path)
    first = asyncio.create_task(run_if_due("dream"))
    await _wait_for(lambda: ran)
    await run_if_due("dream")  # returns at once
    release.set()
    await first

    assert ran == ["ran"]


async def test_without_a_store_nothing_is_due(sched, registry):
    ran: list[str] = []

    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None:
        ran.append("ran")

    await run_if_due("dream")

    assert ran == []


async def test_run_if_due_refuses_a_calendar_job(sched, registry):
    @sched.cron(id="nightly", hour=3)
    def nightly() -> None: ...

    with pytest.raises(LookupError, match="not an 'every' job"):
        await run_if_due("nightly")


@pytest.mark.parametrize(
    "kwargs, match",
    [
        ({"period": timedelta(0)}, "positive period"),
        ({"period": timedelta(days=1), "check_every": timedelta(0)}, "check_every"),
        ({"period": timedelta(days=1), "retry_after": timedelta(0)}, "retry_after"),
    ],
)
def test_bad_every_policy_is_refused(sched, kwargs, match):
    with pytest.raises(TaskRegistrationError, match=match):
        sched.every(id="x", **kwargs)(lambda: None)


def test_a_when_that_needs_arguments_is_refused(sched):
    with pytest.raises(TaskRegistrationError, match="'when' conditions take no arguments"):
        sched.every(id="x", period=timedelta(days=1), when=lambda chat: True)(lambda: None)


async def test_every_runs_soon_after_start_and_not_again_after_a_restart(tmp_path, registry):
    """End to end through APScheduler: the first check runs the job; a restart
    inside the period does not run it again."""
    ran: list[str] = []

    def declare(target: AppScheduler) -> None:
        @target.every(id="dream", period=timedelta(days=1), check_every=timedelta(seconds=1))
        def dream() -> None:
            ran.append("ran")

    first = AppScheduler()
    declare(first)
    async with running(first, tmp_path):
        await _wait_for(lambda: ran)

    shared_module._registry.clear()
    second = AppScheduler()
    declare(second)
    async with running(second, tmp_path):
        await asyncio.sleep(1.5)

    assert ran == ["ran"]


# ── persistence and startup reconciliation ───────────────────────────────


async def test_apschedulers_store_is_in_memory(sched, tmp_path):
    async with running(sched, tmp_path):
        store = sched.apscheduler._jobstores["default"]

        assert isinstance(store, MemoryJobStore)
        assert (tmp_path / constants_module.JOB_STORE_FILENAME).exists()  # the state table


async def test_due_checks_never_write_to_disk(sched, tmp_path, monkeypatch):
    """The point of the in-memory store: an ``every`` job's check fires every
    minute, and with a persistent store each firing was a synchronous SQLite
    write on the event loop. A check that finds nothing due must only read."""
    checks: list[str] = []
    real_is_due = runner_module.is_due

    def counting_is_due(*args, **kwargs):
        checks.append("checked")
        return real_is_due(*args, **kwargs)

    monkeypatch.setattr(runner_module, "is_due", counting_is_due)
    monkeypatch.setattr(session_module, "is_due", counting_is_due)

    @sched.every(id="quiet.every", period=timedelta(days=1), check_every=timedelta(seconds=0.1))
    def job() -> None: ...

    # Seeded before the start: seeded after it, the job's first run (a job
    # that never ran is due at once) could still be writing its outcome.
    _started(
        sched,
        tmp_path,
        states={"quiet.every": {"last_status": "succeeded", "last_finished_at": datetime.now(UTC)}},
    )
    try:
        path = tmp_path / constants_module.JOB_STORE_FILENAME
        before = (path.read_bytes(), path.stat().st_mtime_ns)
        await _wait_for(lambda: len(checks) >= 5)
        after = (path.read_bytes(), path.stat().st_mtime_ns)
    finally:
        sched.shutdown()

    assert after == before
    assert not path.with_name(path.name + "-journal").exists()


async def test_code_replaces_what_the_store_remembers(tmp_path, registry):
    """The definition in source wins at every start, so an operator's
    reschedule lasts until the next restart and no longer."""
    first = AppScheduler()

    @first.cron(id="billing.reconcile", hour=1, minute=0)
    def reconcile_v1() -> None: ...

    async with running(first, tmp_path):
        assert "hour='1'" in str(first.get_job("billing.reconcile").trigger)

    shared_module._registry.clear()
    second = AppScheduler()

    @second.cron(id="billing.reconcile", hour=4, minute=30)
    def reconcile_v2() -> None: ...

    async with running(second, tmp_path):
        trigger = str(second.get_job("billing.reconcile").trigger)

    assert "hour='4'" in trigger and "minute='30'" in trigger


async def test_a_stored_job_nobody_declares_is_removed(tmp_path, registry):
    gone = AppScheduler()

    @gone.cron(id="removed.task", hour=1)
    def old_name() -> None: ...

    async with running(gone, tmp_path):
        assert gone.get_job("removed.task") is not None

    shared_module._registry.clear()
    fresh = AppScheduler()
    async with running(fresh, tmp_path):
        # Left alone it would fire forever with nothing behind it.
        assert fresh.get_job("removed.task") is None


async def test_configuring_a_running_scheduler_is_refused(sched, tmp_path):
    async with running(sched, tmp_path):
        with pytest.raises(RuntimeError, match="before starting"):
            sched.configure(data_dir=tmp_path)


async def test_apscheduler_controls_remain_available(sched, tmp_path):
    @sched.interval(id="email.flush", seconds=30)
    def flush() -> None: ...

    async with running(sched, tmp_path):
        sched.pause_job("email.flush")
        assert sched.get_job("email.flush").next_run_time is None
        sched.resume_job("email.flush")
        assert sched.get_job("email.flush").next_run_time is not None


async def test_an_unregistered_id_raises_where_apscheduler_reports_it(registry):
    with pytest.raises(LookupError):
        await run_registered("never.declared")


def test_the_runtime_owns_exactly_one_scheduler():
    from local_runtime.scheduler import scheduler as shared

    assert isinstance(shared, AppScheduler)
    assert module.scheduler is shared


def test_housekeeping_declares_its_job():
    """The first adopter: proof the decorator works from a feature module."""
    import importlib

    from local_runtime.runtime import housekeeping

    if "runtime.log_pruning" not in runner_module.registered_ids():
        # An earlier test emptied the shared registry; re-import to declare.
        importlib.reload(housekeeping)

    assert shared_module._registry["runtime.log_pruning"].func is housekeeping.prune_old_logs


def test_declaring_a_job_prints_nothing(sched, capsys):
    """Declarations run at import time, and the runtime CLI's stdout carries a
    JSON protocol: a single log line there makes the caller reject the whole
    reply (it broke the daemon-control e2e once already)."""

    @sched.cron(id="quiet.task", hour=1)
    def quiet() -> None: ...

    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == ""


# ── nudges: the event-driven check ───────────────────────────────────────


def _declare_dream(target: AppScheduler, ran: list[str]) -> None:
    # A long tick, so only a nudge can run it within the test.
    @target.every(id="dream", period=timedelta(days=1), check_every=timedelta(hours=1))
    def dream() -> None:
        ran.append("ran")


async def test_a_nudge_runs_a_due_every_job_now(sched, tmp_path):
    ran: list[str] = []
    _declare_dream(sched, ran)

    async with running(sched, tmp_path):
        await _wait_recorded(sched, "dream")  # never ran, so due at the first check
        _set_state(tmp_path, "dream", last_finished_at=datetime.now(UTC) - timedelta(days=2))
        await asyncio.sleep(0.2)
        assert ran == ["ran"]  # due again, but the next tick is an hour away

        assert sched.nudge("turn_finished") == ["dream"]
        await _wait_for(lambda: len(ran) == 2)

    assert ran == ["ran", "ran"]


async def test_a_nudge_still_asks_whether_the_job_is_due(sched, tmp_path):
    ran: list[str] = []
    _declare_dream(sched, ran)

    async with running(sched, tmp_path):
        sched.nudge("turn_finished")
        await _wait_for(lambda: ran)
        sched._last_nudge.clear()  # past the debounce
        assert sched.nudge("turn_finished") == ["dream"]
        await asyncio.sleep(0.2)

    assert ran == ["ran"]  # checked again, not due for a day


async def test_a_nudge_leaves_calendar_jobs_alone(sched, tmp_path):
    @sched.cron(id="nightly", hour=3, minute=15)
    def nightly() -> None: ...

    @sched.interval(id="sweep", hours=6)
    def sweep() -> None: ...

    async with running(sched, tmp_path):
        before = {job.id: job.next_run_time for job in sched.get_jobs()}
        assert sched.nudge("turn_finished") == []
        after = {job.id: job.next_run_time for job in sched.get_jobs()}

    assert after == before


async def test_nudges_close_together_collapse(sched, tmp_path):
    ran: list[str] = []
    _declare_dream(sched, ran)

    async with running(sched, tmp_path):
        assert sched.nudge("turn_finished") == ["dream"]
        assert sched.nudge("turn_finished") == []


def test_a_nudge_before_start_does_nothing(sched):
    ran: list[str] = []
    _declare_dream(sched, ran)

    assert sched.nudge("turn_finished") == []


# ── the turn-finished event ──────────────────────────────────────────────


class _NudgeRecorder:
    def __init__(self) -> None:
        self.reasons: list[str] = []

    def nudge(self, signal: str) -> list[str]:
        self.reasons.append(signal)
        return []


def _lifecycle(event, from_state, to_state):
    from local_runtime.chatlifecycle.schema import ChatLifecycleTransition

    return ChatLifecycleTransition(
        chat_id="chat_1",
        scope_key="chat_1",
        event=event,
        from_state=from_state,
        to_state=to_state,
    )


async def test_a_persisted_turn_nudges_the_scheduler(monkeypatch):
    from local_runtime.chatlifecycle.events import ChatLifecycleEvent as E
    from local_runtime.chatlifecycle.states import ChatLifecycleState as S
    from local_runtime.scheduler import events_router

    recorder = _NudgeRecorder()
    monkeypatch.setattr(events_router, "scheduler", recorder)

    await events_router.nudge_on_turn_finished(
        _lifecycle(E.TURN_COMPLETED, S.STREAMING, S.PERSISTING)
    )
    assert recorder.reasons == []  # still writing the turn

    await events_router.nudge_on_turn_finished(
        _lifecycle(E.PERSIST_SUCCEEDED, S.PERSISTING, S.IDLE)
    )
    assert recorder.reasons == ["turn_finished"]


async def test_the_router_hears_turns_on_the_runtime_bus(monkeypatch):
    """Wired the way main.py wires it: include the router, publish a fact."""
    from local_runtime.chatlifecycle.events import ChatLifecycleEvent as E
    from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
    from local_runtime.chatlifecycle.states import ChatLifecycleState as S
    from local_runtime.event_bus.app import RuntimeEventApp
    from local_runtime.scheduler import events_router

    recorder = _NudgeRecorder()
    monkeypatch.setattr(events_router, "scheduler", recorder)
    app = RuntimeEventApp()
    app.include_router(events_router.scheduler_turn_events)
    await app.start()
    try:
        ChatLifecyclePublisher(app).publish_transition(
            _lifecycle(E.PERSIST_SUCCEEDED, S.PERSISTING, S.IDLE)
        )
        await _wait_for(lambda: recorder.reasons)
    finally:
        await app.close()

    assert recorder.reasons == ["turn_finished"]


# ── services and context ─────────────────────────────────────────────────


class _Manager:
    """Stands in for SessionManager: what a job would reach for."""

    def __init__(self, *, streaming: bool = False) -> None:
        self.streaming = streaming
        self.calls: list[str] = []


def get_manager() -> _Manager:
    raise RuntimeError("get_manager must be overridden")


async def get_manager_async() -> _Manager:
    raise RuntimeError("get_manager_async must be overridden")


async def test_a_job_gets_its_services_from_the_overrides(sched, registry):
    manager = _Manager()
    sched.dependency_overrides[get_manager] = lambda: manager

    @sched.cron(id="uses.manager", hour=1)
    def job(m: _Manager = Depends(get_manager)) -> None:
        m.calls.append("async")

    await run_registered("uses.manager")

    assert manager.calls == ["async"]


async def test_annotated_depends_work(sched, registry):
    manager = _Manager()

    def provide() -> _Manager:
        return manager

    sched.dependency_overrides[get_manager] = provide

    @sched.cron(id="annotated", hour=1)
    def job(m: Annotated[_Manager, Depends(get_manager)]) -> None:
        m.calls.append("annotated")

    await run_registered("annotated")

    assert manager.calls == ["annotated"]


async def test_an_async_provider_is_awaited(sched, registry):
    manager = _Manager()

    async def provide() -> _Manager:
        await asyncio.sleep(0)
        return manager

    sched.dependency_overrides[get_manager_async] = provide

    @sched.cron(id="async.override", hour=1)
    async def job(m: _Manager = Depends(get_manager_async)) -> None:
        m.calls.append("ran")

    await run_registered("async.override")

    assert manager.calls == ["ran"]


async def test_a_job_context_carries_the_previous_outcome(sched, tmp_path):
    seen: list[JobContext] = []

    @sched.cron(id="digest", hour=1)
    def digest(ctx: JobContext) -> None:
        seen.append(ctx)

    _configured(sched, tmp_path)
    await run_registered("digest")
    await run_registered("digest")

    assert [ctx.job_id for ctx in seen] == ["digest", "digest"]
    assert seen[0].previous is None
    # The second run sees the first one's outcome, not its own start.
    assert seen[1].previous.last_status == "succeeded"
    assert seen[1].previous.last_success_at is not None


async def test_when_and_watermark_get_services_too(sched, tmp_path):
    manager = _Manager(streaming=True)
    sched.dependency_overrides[get_manager] = lambda: manager
    ran: list[str] = []

    def runtime_is_idle(m: _Manager = Depends(get_manager)) -> bool:
        return not m.streaming

    def latest_input(m: _Manager = Depends(get_manager), ctx: JobContext = None) -> str:
        m.calls.append(f"watermark for {ctx.job_id}")
        return "v1"

    @sched.every(id="dream", period=timedelta(days=1), when=runtime_is_idle, watermark=latest_input)
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    await run_if_due("dream")  # a chat is streaming: not now
    assert ran == []

    manager.streaming = False
    await run_if_due("dream")

    assert ran == ["ran"]
    assert manager.calls == ["watermark for dream"]


async def test_an_unwired_service_fails_the_run_and_says_why(sched, tmp_path):
    from local_runtime.event_bus.providers import (
        ProviderNotConfiguredError,
        get_session_manager,
    )

    @sched.cron(id="unwired", hour=1)
    def job(m=Depends(get_session_manager)) -> None: ...

    _configured(sched, tmp_path)
    with pytest.raises(ProviderNotConfiguredError):
        await run_registered("unwired")

    state = sched.job_state("unwired")
    assert state.last_status == "failed"
    assert "ProviderNotConfiguredError" in state.last_error


async def test_configure_shares_the_event_apps_mapping(sched, tmp_path):
    """main.py passes RuntimeEventApp.dependency_overrides itself: one wiring
    serves handlers and jobs, including entries added after configure."""
    from local_runtime.event_bus.app import RuntimeEventApp

    events = RuntimeEventApp()
    manager = _Manager()

    @sched.cron(id="shared", hour=1)
    def job(m: _Manager = Depends(get_manager)) -> None:
        m.calls.append("ran")

    sched.configure(data_dir=tmp_path, dependency_overrides=events.dependency_overrides)
    events.dependency_overrides[get_manager] = lambda: manager
    await run_registered("shared")

    assert manager.calls == ["ran"]
    assert sched.dependency_overrides is events.dependency_overrides


@pytest.mark.parametrize(
    "func, match",
    [
        (lambda payload: None, "take no arguments other than Depends"),
        (lambda m=Depends(): None, "needs an explicit provider"),
    ],
)
def test_bad_job_parameters_fail_at_declaration(sched, func, match):
    with pytest.raises(TaskRegistrationError, match=match):
        sched.cron(id="bad.params", hour=1)(func)


def test_a_positional_only_service_is_refused(sched):
    def job(m=Depends(get_manager), /) -> None: ...

    with pytest.raises(TaskRegistrationError, match="positional-only"):
        sched.cron(id="positional", hour=1)(job)


# ── retry budget (Codex's retry_remaining) ───────────────────────────────


async def test_a_failure_spends_one_retry_and_sets_retry_at(sched, tmp_path):
    @sched.every(id="dream", period=timedelta(days=1), retry_after=timedelta(minutes=10))
    def dream() -> None:
        raise ValueError("gateway down")

    _configured(sched, tmp_path)
    with pytest.raises(ValueError):
        await run_if_due("dream")

    state = sched.job_state("dream")
    assert state.last_status == "failed"
    assert state.retry_remaining == job_state_module.DEFAULT_RETRY_BUDGET - 1
    assert abs(state.retry_at - (datetime.now(UTC) + timedelta(minutes=10))) < timedelta(minutes=1)


async def test_a_spent_budget_falls_back_to_the_period(sched, tmp_path):
    attempts: list[int] = []

    @sched.every(id="dream", period=timedelta(days=1), retry_budget=2)
    def dream() -> None:
        attempts.append(1)
        raise ValueError("still down")

    _configured(sched, tmp_path)
    past = datetime.now(UTC) - timedelta(seconds=1)
    for _ in range(2):
        with pytest.raises(ValueError):
            await run_if_due("dream")
        _set_state(tmp_path, "dream", retry_at=past)
    assert sched.job_state("dream").retry_remaining == 0

    await run_if_due("dream")  # retry_at passed, but the budget is spent
    assert len(attempts) == 2

    _set_state(tmp_path, "dream", last_finished_at=datetime.now(UTC) - timedelta(days=1, minutes=1))
    with pytest.raises(ValueError):
        await run_if_due("dream")  # a period later: runs, on a refilled budget
    assert len(attempts) == 3
    assert sched.job_state("dream").retry_remaining == 1


async def test_new_input_refills_a_spent_budget_at_once(sched, tmp_path):
    attempts: list[int] = []
    version = ["v1"]

    @sched.every(id="dream", period=timedelta(days=1), retry_budget=1, watermark=lambda: version[0])
    def dream() -> None:
        attempts.append(1)
        if version[0] == "v1":
            raise ValueError("bad input")

    _configured(sched, tmp_path)
    with pytest.raises(ValueError):
        await run_if_due("dream")
    await run_if_due("dream")  # spent, input unchanged: waits
    assert len(attempts) == 1

    version[0] = "v2"
    await run_if_due("dream")  # input moved: runs now

    assert len(attempts) == 2
    state = sched.job_state("dream")
    assert state.last_status == "succeeded"
    assert state.retry_remaining == 1
    assert state.retry_at is None


async def test_a_calendar_job_records_its_budget_without_retry_at(sched, tmp_path):
    @sched.cron(id="nightly", hour=3)
    def nightly() -> None:
        raise ValueError("disk full")

    _configured(sched, tmp_path)
    remaining: list[int] = []
    for _ in range(job_state_module.DEFAULT_RETRY_BUDGET + 1):
        with pytest.raises(ValueError):
            await run_registered("nightly")
        remaining.append(sched.job_state("nightly").retry_remaining)

    # Spent after three; the next scheduled firing starts on a full budget.
    assert remaining == [2, 1, 0, 2]
    state = sched.job_state("nightly")
    assert state.retry_at is None  # its schedule is the retry
    assert state.consecutive_failures == job_state_module.DEFAULT_RETRY_BUDGET + 1


def test_a_retry_budget_below_one_is_refused(sched):
    with pytest.raises(TaskRegistrationError, match="retry_budget"):
        sched.every(id="x", period=timedelta(days=1), retry_budget=0)(lambda: None)


def test_an_older_state_table_gains_the_retry_columns(tmp_path):
    from local_runtime.scheduler.job_state import JobStateStore

    db = tmp_path / "old.db"
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "CREATE TABLE scheduler_job_state (job_id TEXT PRIMARY KEY, last_status TEXT,"
            " last_started_at TEXT, last_finished_at TEXT, last_success_at TEXT,"
            " last_error TEXT, last_attempts INTEGER,"
            " consecutive_failures INTEGER NOT NULL DEFAULT 0, input_watermark TEXT,"
            " last_success_watermark TEXT)"
        )

    store = JobStateStore(db)
    store.record_failed("job", attempts=1, error="boom")

    assert store.get("job").retry_remaining == job_state_module.DEFAULT_RETRY_BUDGET - 1


# ── metrics ──────────────────────────────────────────────────────────────


class _RecordingMetrics:
    def __init__(self) -> None:
        self.counters: list[tuple[str, str]] = []
        self.histograms: list[tuple[str, str]] = []

    def counter(self, name, value, tags) -> None:
        self.counters.append((name, tags["status"]))

    def histogram(self, name, value, tags) -> None:
        assert value >= 0
        self.histograms.append((name, tags["status"]))


async def test_runs_emit_codex_shaped_counters(sched, tmp_path):
    metrics = _RecordingMetrics()
    fail = [True]
    version = ["v1"]

    @sched.cron(id="digest", hour=1, watermark=lambda: version[0])
    def digest() -> None:
        if fail[0]:
            raise ValueError("boom")

    sched.configure(data_dir=tmp_path, metrics=metrics)
    with pytest.raises(ValueError):
        await run_registered("digest")
    fail[0] = False
    await run_registered("digest")
    await run_registered("digest")  # same watermark: unchanged

    runs = constants_module.METRIC_JOB_RUNS
    assert metrics.counters == [
        (runs, "started"),
        (runs, "failed"),
        (runs, "started"),
        (runs, "succeeded"),
        (runs, "unchanged"),
    ]
    e2e = constants_module.METRIC_JOB_E2E_MS
    assert metrics.histograms == [(e2e, "failed"), (e2e, "succeeded")]


async def test_a_broken_metrics_sink_never_fails_a_job(sched, tmp_path):
    class Broken:
        def counter(self, *args) -> None:
            raise RuntimeError("sink down")

        def histogram(self, *args) -> None:
            raise RuntimeError("sink down")

    ran: list[str] = []

    @sched.cron(id="ok", hour=1)
    def ok() -> None:
        ran.append("ran")

    sched.configure(data_dir=tmp_path, metrics=Broken())
    await run_registered("ok")

    assert ran == ["ran"]
    assert sched.job_state("ok").last_status == "succeeded"


# ── named triggers ───────────────────────────────────────────────────────


def _declare_woken(target: AppScheduler, job_id: str, wake_on, ran: list[str]) -> None:
    @target.every(
        id=job_id, period=timedelta(days=1), check_every=timedelta(hours=1), wake_on=wake_on
    )
    def job() -> None:
        ran.append(job_id)


async def test_a_signal_nudges_only_the_jobs_that_asked_for_it(sched, tmp_path):
    ran: list[str] = []
    _declare_woken(sched, "on.turns", ("turn_finished",), ran)
    _declare_woken(sched, "on.network", ("network_online",), ran)

    async with running(sched, tmp_path):
        await _wait_recorded(sched, "on.turns", "on.network")  # both due at the first check
        ran.clear()
        long_ago = datetime.now(UTC) - timedelta(days=2)
        _set_state(tmp_path, "on.turns", last_finished_at=long_ago)
        _set_state(tmp_path, "on.network", last_finished_at=long_ago)
        assert sched.nudge("network_online") == ["on.network"]
        await _wait_for(lambda: ran)
        await asyncio.sleep(0.2)

    assert ran == ["on.network"]  # on.turns is due too, but waits for its tick


async def test_the_default_signal_is_a_finished_turn(sched, tmp_path):
    ran: list[str] = []

    @sched.every(id="dream", period=timedelta(days=1), check_every=timedelta(hours=1))
    def dream() -> None:
        ran.append("dream")

    async with running(sched, tmp_path):
        assert sched.nudge("auth_restored") == []
        assert sched.nudge("turn_finished") == ["dream"]


async def test_each_signal_is_debounced_on_its_own(sched, tmp_path):
    ran: list[str] = []
    _declare_woken(sched, "both", ("turn_finished", "network_online"), ran)

    async with running(sched, tmp_path):
        assert sched.nudge("turn_finished") == ["both"]
        assert sched.nudge("turn_finished") == []  # same signal, too soon
        assert sched.nudge("network_online") == ["both"]  # another signal


def test_an_unknown_signal_is_refused(sched):
    with pytest.raises(TaskRegistrationError, match="unknown wake_on"):
        sched.every(id="x", period=timedelta(days=1), wake_on=("network_up",))(lambda: None)
    with pytest.raises(ValueError, match="Unknown scheduler signal"):
        sched.nudge("network_up")


async def test_network_and_auth_facts_map_to_signals(monkeypatch):
    from local_runtime.network.schema import NetworkTransitioned
    from local_runtime.network.states import NetworkState as N
    from local_runtime.scheduler import events_router
    from local_runtime.schemas.auth_events import AuthTransitioned
    from local_runtime.state_machines.auth.states import AuthState as A

    recorder = _NudgeRecorder()
    monkeypatch.setattr(events_router, "scheduler", recorder)

    await events_router.nudge_on_network_online(
        NetworkTransitioned(from_state=N.ONLINE, to_state=N.OFFLINE)
    )
    await events_router.nudge_on_network_online(
        NetworkTransitioned(from_state=N.OFFLINE, to_state=N.ONLINE)
    )
    await events_router.nudge_on_auth_restored(
        AuthTransitioned(from_state=A.AUTHENTICATED, to_state=A.EXPIRED)
    )
    await events_router.nudge_on_auth_restored(
        AuthTransitioned(from_state=A.EXPIRED, to_state=A.AUTHENTICATED)
    )

    assert recorder.reasons == ["network_online", "auth_restored"]


async def test_all_scheduler_routers_hear_their_facts_on_the_bus(monkeypatch):
    from local_runtime.event_bus.app import RuntimeEventApp
    from local_runtime.network.publisher import NetworkPublisher
    from local_runtime.network.states import NetworkState as N
    from local_runtime.scheduler import events_router

    recorder = _NudgeRecorder()
    monkeypatch.setattr(events_router, "scheduler", recorder)
    app = RuntimeEventApp()
    for router in events_router.scheduler_routers:
        app.include_router(router)
    await app.start()
    try:
        _publish_network(NetworkPublisher(app), N.OFFLINE, N.ONLINE)
        await _wait_for(lambda: recorder.reasons)
    finally:
        await app.close()

    assert recorder.reasons == ["network_online"]


def _publish_network(publisher, from_state, to_state) -> None:
    from local_runtime.network.schema import NetworkTransitioned

    publisher._emit(NetworkTransitioned(from_state=from_state, to_state=to_state))


# ── metrics forwarded to the desktop ─────────────────────────────────────


class _FakeSocket:
    def __init__(self) -> None:
        self.broadcasts: list[tuple[str, dict]] = []

    async def broadcast(self, event_type: str, payload: dict) -> None:
        self.broadcasts.append((event_type, payload))

    async def emit_to_chat(self, chat_id: str, event_type: str, payload: dict) -> None:
        raise AssertionError("scheduler metrics are broadcast, not sent to a chat")


async def test_job_metrics_reach_clients_as_socket_broadcasts(sched, tmp_path):
    """Wired the way main.py wires it: the publisher is the scheduler's sink,
    the metric router is included, and the socket emitter is overridden."""
    from local_runtime.event_bus.app import RuntimeEventApp
    from local_runtime.event_bus.providers import get_socket_emitter
    from local_runtime.scheduler.events_router import scheduler_routers
    from local_runtime.scheduler.metrics import SchedulerMetricsPublisher

    app = RuntimeEventApp()
    socket = _FakeSocket()
    app.dependency_overrides[get_socket_emitter] = lambda: socket
    for router in scheduler_routers:
        app.include_router(router)
    await app.start()

    @sched.cron(id="runtime.log_pruning", hour=3)
    def prune() -> None: ...

    sched.configure(data_dir=tmp_path, metrics=SchedulerMetricsPublisher(app))
    try:
        await run_registered("runtime.log_pruning")
        await _wait_for(lambda: socket.broadcasts)
        await asyncio.sleep(0.1)  # nothing else follows
    finally:
        await app.close()

    # One sample per finished run: its duration. ``started`` and the outcome
    # counter stay in the logs and the state table.
    assert [event for event, _ in socket.broadcasts] == ["scheduler_metric"]
    payload = socket.broadcasts[0][1]
    assert (payload["kind"], payload["name"]) == ("histogram", constants_module.METRIC_JOB_E2E_MS)
    assert payload["tags"] == {"job_id": "runtime.log_pruning", "status": "succeeded"}
    assert payload["value"] >= 0
    # Only names, a job id, a status and numbers leave the runtime.
    assert set(payload) == {"kind", "name", "value", "tags"}


def test_only_the_finished_run_sample_is_published():
    """The publisher drops what a duration already covers: a failed run is
    one sample, an unchanged skip (which has no duration) is one sample."""
    from local_runtime.scheduler.metrics import SchedulerMetricsPublisher

    published: list[tuple[str, str]] = []

    class _App:
        def publish(self, event):
            published.append((event.kind, event.tags["status"]))
            return event

    sink = SchedulerMetricsPublisher(_App())
    runs, e2e = constants_module.METRIC_JOB_RUNS, constants_module.METRIC_JOB_E2E_MS
    sink.counter(runs, 1, {"job_id": "j", "status": "started"})
    sink.counter(runs, 1, {"job_id": "j", "status": "failed"})
    sink.histogram(e2e, 12.0, {"job_id": "j", "status": "failed"})
    sink.counter(runs, 1, {"job_id": "j", "status": "unchanged"})

    assert published == [("histogram", "failed"), ("counter", "unchanged")]


# ── timezone fallback ────────────────────────────────────────────────────


@pytest.mark.parametrize("timezone", [None, "", "Mars/Olympus_Mons"])
async def test_no_usable_timezone_means_the_host_zone_not_utc(sched, tmp_path, timezone):
    """Only the desktop passes a zone. A runtime started any other way used to
    run "03:15" in UTC; unset or unknown now means the host's own zone."""
    from tzlocal import get_localzone

    @sched.cron(id="nightly", hour=3, minute=15)
    def nightly() -> None: ...

    sched.configure(data_dir=tmp_path, timezone=timezone)
    sched.start()
    try:
        job = sched.get_job("nightly")
        assert str(job.trigger.timezone) == str(get_localzone())
        assert (job.next_run_time.hour, job.next_run_time.minute) == (3, 15)
    finally:
        sched.shutdown(wait=False)
        await asyncio.sleep(0)


# ── review fixes (MR !714) ───────────────────────────────────────────────


async def test_an_unchanged_skip_clears_an_earlier_failure(sched, tmp_path):
    """The row is where someone looks to see why a job stopped working, so a
    healthy skip must not keep showing the last failure's error and backoff."""
    version = ["v1"]

    @sched.cron(id="digest", hour=1, watermark=lambda: version[0])
    def digest() -> None:
        if version[0] == "v2":
            raise ValueError("bad v2 input")

    _configured(sched, tmp_path)
    await run_registered("digest")  # v1 succeeds
    version[0] = "v2"
    with pytest.raises(ValueError):
        await run_registered("digest")  # v2 fails
    failed = sched.job_state("digest")
    assert failed.last_error and failed.consecutive_failures == 1

    version[0] = "v1"
    await run_registered("digest")  # back to v1: unchanged since the last success

    state = sched.job_state("digest")
    assert state.last_status == "unchanged"
    assert state.last_error is None
    assert state.retry_at is None
    assert state.consecutive_failures == 0
    assert state.retry_remaining == job_state_module.DEFAULT_RETRY_BUDGET


class _Service:
    pass


def _generator_provider():
    yield _Service()


async def _async_generator_provider():
    yield _Service()


@pytest.mark.parametrize(
    "provider, reason",
    [
        (_Service, "is a class"),
        (_generator_provider, "is a generator"),
        (_async_generator_provider, "is a generator"),
    ],
)
def test_unsupported_providers_are_refused_at_declaration(sched, provider, reason):
    """The same shapes the event bus refuses for handlers."""

    def job(service=Depends(provider)) -> None: ...

    with pytest.raises(TaskRegistrationError, match=reason):
        sched.cron(id="bad.provider", hour=1)(job)


async def test_an_unsupported_override_fails_the_run(sched, tmp_path):
    """Overrides are wired at runtime, so the check runs on what is called."""
    sched.dependency_overrides[get_manager] = _generator_provider

    @sched.cron(id="overridden", hour=1)
    def job(m=Depends(get_manager)) -> None: ...

    _configured(sched, tmp_path)
    with pytest.raises(TypeError, match="is a generator"):
        await run_registered("overridden")

    assert sched.job_state("overridden").last_status == "failed"


async def test_a_second_scheduler_cannot_take_over_the_module_state(sched, tmp_path, registry):
    async with running(sched, tmp_path):
        other = AppScheduler()
        with pytest.raises(RuntimeError, match="Another AppScheduler is running"):
            other.configure(data_dir=tmp_path / "other")
        with pytest.raises(RuntimeError, match="Another AppScheduler is running"):
            other.start()

    # Once the first one has shut down, a new one may take over.
    later = AppScheduler()
    async with running(later, tmp_path):
        assert later.running


async def test_a_slow_when_is_logged_by_job_id(sched, tmp_path, monkeypatch):
    from structlog.testing import capture_logs

    monkeypatch.setattr(runner_module, "SLOW_CONDITION_SECONDS", 0.001)

    @sched.every(id="dream", period=timedelta(days=1), when=lambda: time.sleep(0.02) or False)
    def dream() -> None: ...

    _configured(sched, tmp_path)
    with capture_logs() as logs:
        await run_if_due("dream")

    slow = [entry for entry in logs if entry["event"] == "scheduler_job_condition_slow"]
    assert slow and slow[0]["job_id"] == "dream"


async def test_a_nudge_from_another_thread_runs_the_job(sched, tmp_path):
    """nudge() only wakes the scheduler thread, so any thread may call it."""
    ran: list[str] = []
    _declare_dream(sched, ran)

    async with running(sched, tmp_path):
        await _wait_recorded(sched, "dream")
        _set_state(tmp_path, "dream", last_finished_at=datetime.now(UTC) - timedelta(days=2))
        assert await asyncio.to_thread(sched.nudge, "turn_finished") == ["dream"]
        await _wait_for(lambda: len(ran) == 2)

    assert ran == ["ran", "ran"]


# ── the scheduler thread: one job at a time, off the event loop ─────────

FAST = timedelta(seconds=0.05)


def _started(sched: AppScheduler, tmp_path, *, states: dict[str, dict] | None = None, **kwargs):
    """Configure, seed state rows, then start: for tests that need a job's
    history in place before the first check."""
    sched.configure(data_dir=tmp_path, **kwargs)
    if states:
        shared_module._state_store.ensure_declared(frozenset(states))
        for job_id, columns in states.items():
            _set_state(tmp_path, job_id, **columns)
    sched.start()
    return sched


async def test_due_jobs_run_one_at_a_time_most_overdue_first(sched, tmp_path):
    order: list[str] = []
    overlap: list[bool] = []
    busy = threading.Lock()

    def declare(job_id: str) -> None:
        @sched.every(id=job_id, period=timedelta(days=1), check_every=FAST)
        def job() -> None:
            overlap.append(not busy.acquire(blocking=False))
            try:
                order.append(job_id)
                time.sleep(0.05)
            finally:
                if not overlap[-1]:
                    busy.release()

    for job_id in ("job.recent", "job.never", "job.old"):
        declare(job_id)
    now = datetime.now(UTC)
    _started(
        sched,
        tmp_path,
        states={
            "job.recent": {"last_status": "succeeded", "last_finished_at": now - timedelta(days=1, hours=1)},
            "job.old": {"last_status": "succeeded", "last_finished_at": now - timedelta(days=3)},
        },
    )
    try:
        await _wait_for(lambda: len(order) == 3)
    finally:
        sched.shutdown()

    assert order == ["job.never", "job.old", "job.recent"]
    assert overlap == [False, False, False]


async def test_an_async_job_past_its_limit_is_cancelled_and_the_next_one_starts(sched, tmp_path):
    """Real cancellation: the job stops where it was waiting, with no thread
    left behind."""
    cancelled: list[str] = []
    after: list[str] = []

    @sched.every(id="job.slow", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.2))
    async def slow() -> None:
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.append("cancelled")
            raise

    @sched.every(id="job.after", period=timedelta(days=1), check_every=FAST)
    def later() -> None:
        after.append("ran")

    _started(
        sched,
        tmp_path,
        states={"job.after": {"last_status": "succeeded",
                              "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: after)
        state = sched.job_state("job.slow")
        threads = [t.name for t in threading.enumerate() if t.name.startswith("zod-scheduler")]
    finally:
        sched.shutdown()

    assert cancelled == ["cancelled"]
    assert state.last_status == "failed"
    assert state.last_error.startswith("JobTimeoutError")
    assert state.retry_at is not None  # an every job comes back after retry_after
    assert threads == ["zod-scheduler"]  # nothing stuck, nothing abandoned
    assert not sched.stalled


async def test_a_job_that_ignores_cancellation_is_abandoned(sched, tmp_path):
    """Swallowing CancelledError must not hold up the queue."""
    release = asyncio.Event()
    finished = threading.Event()
    after: list[str] = []

    @sched.every(id="job.stubborn", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.1))
    async def stubborn() -> None:
        try:
            while not release.is_set():
                try:
                    await asyncio.sleep(0.05)
                except asyncio.CancelledError:
                    pass  # refuses to stop
        finally:
            finished.set()

    @sched.every(id="job.after", period=timedelta(days=1), check_every=FAST)
    def later() -> None:
        after.append("ran")

    _started(
        sched,
        tmp_path,
        states={"job.after": {"last_status": "succeeded",
                              "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: after)
        state = sched.job_state("job.stubborn")
    finally:
        sched._session.post(release.set)
        await _wait_for(finished.is_set)
        await _wait_for(lambda: not sched._stuck_job_ids())
        sched.shutdown()

    assert state.last_status == "failed"
    assert state.last_error.startswith("JobTimeoutError")


async def test_a_blocking_job_past_its_limit_is_abandoned_by_the_watchdog(sched, tmp_path):
    """A blocking call cannot be cancelled and freezes the scheduler's loop.
    The watchdog, on the runtime's loop, abandons that loop's thread and
    starts a fresh one, so the queue keeps moving."""
    release = threading.Event()
    after: list[str] = []

    @sched.every(id="job.hangs", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.2))
    def hangs() -> None:
        release.wait(10)

    @sched.every(id="job.after", period=timedelta(days=1), check_every=FAST)
    def later() -> None:
        after.append(threading.current_thread().name)

    _started(
        sched,
        tmp_path,
        loop=asyncio.get_running_loop(),
        states={"job.after": {"last_status": "succeeded",
                              "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: after)
        state = sched.job_state("job.hangs")
        threads = [t.name for t in threading.enumerate() if t.name.startswith("zod-scheduler")]
    finally:
        release.set()
        sched.shutdown()

    assert state.last_status == "failed"
    assert state.last_error.startswith("JobTimeoutError")
    assert after == ["zod-scheduler"]
    assert len(threads) == 2  # the frozen one, and its replacement


async def test_an_abandoned_run_records_nothing_when_it_finally_ends(sched, tmp_path):
    release = threading.Event()
    finished = threading.Event()

    @sched.every(id="job.late", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.1))
    def late() -> None:
        release.wait(10)
        finished.set()

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: (s := sched.job_state("job.late")) and s.last_status == "failed")
        release.set()
        await _wait_for(finished.is_set)
        await asyncio.sleep(0.2)
        state = sched.job_state("job.late")
        await _wait_for(
            lambda: len([t for t in threading.enumerate() if t.name == "zod-scheduler"]) == 1
        )  # the frozen thread ended once its call returned
    finally:
        release.set()  # a failed wait above must not leave the frozen thread to the next test
        sched.shutdown()

    assert state.last_status == "failed"  # not overwritten by the late finish


async def test_stuck_runs_stall_the_scheduler_until_one_finishes(sched, tmp_path, monkeypatch):
    monkeypatch.setattr(watchdog_module, "MAX_STUCK_RUNS", 2)
    release = threading.Event()
    stalled_when_run: list[bool] = []

    for job_id in ("stuck.one", "stuck.two"):
        sched.every(id=job_id, period=timedelta(days=1), check_every=FAST,
                    timeout=timedelta(seconds=0.1))(lambda: release.wait(10))

    @sched.every(id="job.waiting", period=timedelta(days=1), check_every=FAST)
    def waiting() -> None:
        stalled_when_run.append(sched.stalled)

    _started(
        sched,
        tmp_path,
        loop=asyncio.get_running_loop(),
        states={"job.waiting": {"last_status": "succeeded",
                                "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: sched.stalled)
        assert stalled_when_run == []  # the stuck jobs were due first
        release.set()
        await _wait_for(lambda: stalled_when_run)
        # The invariant itself, with no timing window: the waiting job ran
        # only once the scheduler was no longer stalled.
        assert stalled_when_run == [False]
        assert not sched.stalled
    finally:
        release.set()
        sched.shutdown()


async def test_a_stuck_job_is_never_started_twice(sched, tmp_path):
    release = threading.Event()
    starts: list[float] = []

    @sched.every(id="job.stuck", period=timedelta(seconds=0.05), retry_after=timedelta(seconds=0.05),
                 check_every=FAST, timeout=timedelta(seconds=0.1))
    def stuck() -> None:
        starts.append(time.monotonic())
        release.wait(10)

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: (s := sched.job_state("job.stuck")) and s.last_status == "failed")
        await asyncio.sleep(0.6)  # due again many times over, on the fresh loop
        count = len(starts)
    finally:
        release.set()
        sched.shutdown()

    assert count == 1


async def test_shutdown_does_not_wait_for_a_blocking_job(sched, tmp_path, monkeypatch):
    # The real grace: waiting it out on a frozen loop would take six seconds.
    monkeypatch.setattr(session_module, "CANCEL_GRACE_SECONDS", 5.0)
    monkeypatch.setattr(lifecycle_module, "CANCEL_GRACE_SECONDS", 5.0)
    started = threading.Event()
    release = threading.Event()

    @sched.every(id="job.slow", period=timedelta(days=1), check_every=FAST)
    def slow() -> None:
        started.set()
        release.wait(10)

    _started(sched, tmp_path)
    try:
        await _wait_for(started.is_set)
        began = time.monotonic()
        sched.shutdown()
        took = time.monotonic() - began
    finally:
        release.set()

    assert took < 2.0  # one second to see the loop is frozen, then it gives up
    assert not sched.running


async def test_shutdown_cancels_an_awaiting_job(sched, tmp_path):
    """An async job does not outlive the scheduler: it is cancelled, and its
    thread ends."""
    started = threading.Event()
    cancelled = threading.Event()

    @sched.every(id="job.waits", period=timedelta(days=1), check_every=FAST)
    async def waits() -> None:
        started.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    _started(sched, tmp_path)
    await _wait_for(started.is_set)
    sched.shutdown()

    assert cancelled.is_set()
    assert not [t for t in threading.enumerate() if t.name.startswith("zod-scheduler")]


async def test_no_job_runs_during_the_startup_grace(sched, tmp_path, monkeypatch):
    clock = SimpleNamespace(now=1000.0)
    monkeypatch.setattr(session_module, "time", SimpleNamespace(monotonic=lambda: clock.now, time=time.time))
    ran: list[float] = []
    checked = threading.Event()
    original_start_next = session_module._Session._start_next

    def observed_start_next(session):
        original_start_next(session)
        checked.set()

    monkeypatch.setattr(session_module._Session, "_start_next", observed_start_next)

    @sched.every(id="job.graced", period=timedelta(days=1), check_every=FAST)
    def graced() -> None:
        ran.append(clock.now)

    _started(sched, tmp_path, startup_grace=timedelta(seconds=60))
    try:
        await _wait_for(checked.is_set)
        assert ran == []
        checked.clear()
        clock.now = 1059.999
        session = sched._session
        session.loop.call_soon_threadsafe(session.request_check, {"job.graced"})
        await _wait_for(checked.is_set)
        assert ran == []
        clock.now = 1060.0
        session.loop.call_soon_threadsafe(session.request_check, {"job.graced"})
        await _wait_for(lambda: ran)
    finally:
        sched.shutdown()

    assert ran == [1060.0]


async def test_a_due_time_less_than_a_tick_away_counts_as_due(sched, tmp_path):
    """Otherwise a daily job runs a tick after it is due, and finishing a
    moment after that tick, slips one tick later every day."""
    ran: list[str] = []

    @sched.every(id="dream", period=timedelta(days=1))
    def dream() -> None:
        ran.append("ran")

    _configured(sched, tmp_path)
    shared_module._state_store.ensure_declared(frozenset({"dream"}))
    almost = datetime.now(UTC) - timedelta(days=1) + timedelta(seconds=30)
    _set_state(tmp_path, "dream", last_status="succeeded", last_finished_at=almost)

    await run_if_due("dream")
    assert ran == []  # 30 s early, no tolerance
    await run_if_due("dream", early=timedelta(minutes=1))
    assert ran == ["ran"]


async def test_the_event_loop_stays_free_while_a_job_runs(sched, tmp_path):
    """The Runtime loop processes a sentinel while a CPU job is still blocked."""
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    @sched.every(id="job.busy", period=timedelta(days=1), check_every=FAST)
    def busy() -> None:
        started.set()
        end = time.monotonic() + budget(30)
        try:
            while not release.is_set() and time.monotonic() < end:
                sum(i * i for i in range(1000))
        finally:
            finished.set()

    _started(sched, tmp_path)
    try:
        await _wait_for(started.is_set)
        loop = asyncio.get_running_loop()
        sentinel = loop.create_future()
        loop.call_soon(sentinel.set_result, None)
        await asyncio.wait_for(sentinel, budget(10))
        assert not finished.is_set(), "the Runtime loop ran before the worker finished"
    finally:
        release.set()
        sched.shutdown()


async def test_metrics_are_delivered_on_the_event_loop(sched, tmp_path):
    loop_thread = threading.get_ident()
    seen: list[tuple[str, str, bool]] = []

    class Sink:
        def counter(self, name, value, tags):
            seen.append(("counter", tags["status"], threading.get_ident() == loop_thread))

        def histogram(self, name, value, tags):
            seen.append(("histogram", tags["status"], threading.get_ident() == loop_thread))

    @sched.every(id="job.measured", period=timedelta(days=1), check_every=FAST)
    def measured() -> None: ...

    _started(sched, tmp_path, metrics=Sink(), loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: ("histogram", "succeeded", True) in seen)
    finally:
        sched.shutdown()

    assert all(on_loop for *_, on_loop in seen)


async def test_run_on_runtime_runs_a_coroutine_on_the_event_loop(sched, tmp_path):
    loop_thread = threading.get_ident()
    results: list[object] = []

    async def where() -> int:
        await asyncio.sleep(0)
        return threading.get_ident()

    async def never() -> None:
        await asyncio.sleep(10)

    @sched.every(id="job.bridged", period=timedelta(days=1), check_every=FAST)
    def bridged(ctx: JobContext) -> None:
        results.append(ctx.run_on_runtime(where()))
        try:
            ctx.run_on_runtime(never(), timeout=0.1)
        except TimeoutError as exc:
            results.append(type(exc).__name__)

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: len(results) == 2)
    finally:
        sched.shutdown()

    assert results == [loop_thread, "TimeoutError"]


def test_run_on_runtime_without_a_loop_says_so(registry):
    async def anything() -> None: ...

    with pytest.raises(RuntimeError, match="No runtime event loop"):
        JobContext(job_id="x", previous=None).run_on_runtime(anything())


def test_a_non_positive_timeout_is_refused(sched):
    with pytest.raises(TaskRegistrationError, match="timeout must be positive"):
        sched.cron(id="bad.timeout", hour=1, timeout=timedelta(0))(lambda: None)


# ── review fixes: abandoned runs, wake-ups, nudge tolerance, restarts ───


async def test_a_run_abandoned_during_a_slow_watermark_never_starts_the_work(sched, tmp_path):
    """The timeout fell before the work began; doing it anyway would repeat
    it when the recorded failure is retried."""
    body: list[str] = []

    def slow_watermark() -> str:
        time.sleep(0.8)  # blocking: only the watchdog can act on it
        return "v1"

    @sched.every(id="job.slowmark", period=timedelta(days=1), check_every=FAST,
                 watermark=slow_watermark, timeout=timedelta(seconds=0.15))
    def work() -> None:
        body.append("ran")

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: (s := sched.job_state("job.slowmark")) and s.last_status == "failed")
        await asyncio.sleep(0.9)  # the watermark returns while abandoned
    finally:
        sched.shutdown()

    assert body == []


async def test_a_run_abandoned_during_a_retry_wait_makes_no_further_attempt(sched, tmp_path):
    attempts: list[float] = []

    @sched.every(id="job.flaky", period=timedelta(days=1), check_every=FAST, max_attempts=3,
                 retry_min_wait=0.4, retry_max_wait=0.4, timeout=timedelta(seconds=0.2))
    def flaky() -> None:
        attempts.append(time.monotonic())
        raise RetryableTaskError("transient")

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: (s := sched.job_state("job.flaky")) and s.last_status == "failed")
        await asyncio.sleep(1.0)  # past the backoff
    finally:
        sched.shutdown()

    assert len(attempts) == 1


async def test_a_nudge_never_runs_a_job_early(sched, tmp_path):
    """Only the tick may run a job up to one tick early; a signal waits for
    the real due time (and so never cuts a failed job's retry_at short)."""
    ran: list[str] = []
    _declare_dream(sched, ran)  # an hour-long tick

    async with running(sched, tmp_path):
        await _wait_recorded(sched, "dream")
        soon = datetime.now(UTC) - timedelta(days=1) + timedelta(minutes=5)
        _set_state(tmp_path, "dream", last_finished_at=soon)  # due in 5 minutes
        assert sched.nudge("turn_finished") == ["dream"]
        await asyncio.sleep(0.3)

    assert ran == ["ran"]


async def test_the_tick_queues_a_job_due_within_one_tick(sched, tmp_path):
    ran: list[str] = []

    @sched.every(id="dream.tick", period=timedelta(days=1), check_every=timedelta(minutes=10))
    def dream() -> None:
        ran.append("ran")

    soon = datetime.now(UTC) - timedelta(days=1) + timedelta(minutes=5)
    _started(sched, tmp_path, states={"dream.tick": {"last_status": "succeeded",
                                                     "last_finished_at": soon}})
    try:
        await _wait_for(lambda: ran)  # the first tick, 5 minutes early
    finally:
        sched.shutdown()

    assert ran == ["ran"]


async def test_the_tick_wakes_apscheduler(sched, tmp_path, monkeypatch):
    """APScheduler sleeps until its next firing in one timed wait, which may
    not count time the machine slept; the tick wakes it to look again."""

    @sched.every(id="dream.wake", period=timedelta(days=1), check_every=FAST)
    def dream() -> None: ...

    wakeups: list[float] = []
    real = sched.apscheduler.wakeup
    monkeypatch.setattr(sched.apscheduler, "wakeup", lambda: (wakeups.append(1), real())[1])

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: len(wakeups) >= 3)
    finally:
        sched.shutdown()


async def test_a_callable_returning_an_awaitable_is_awaited(sched, tmp_path):
    """Not only ``async def``: an object with an async __call__, or a plain
    function handing back a coroutine, is awaited rather than recorded as
    done while its work never ran."""
    ran: list[str] = []

    class AsyncCallable:
        async def __call__(self) -> None:
            await asyncio.sleep(0)
            ran.append("ran")

    sched.cron(id="sneaky.async", hour=1)(AsyncCallable())
    _configured(sched, tmp_path)

    await run_registered("sneaky.async")

    assert ran == ["ran"]
    assert sched.job_state("sneaky.async").last_status == "succeeded"


async def test_a_calendar_job_that_overruns_is_failed_without_retry_at(sched, tmp_path):
    @sched.interval(id="sweep.hangs", seconds=30, timeout=timedelta(seconds=0.2))
    async def sweep() -> None:
        await asyncio.sleep(30)

    sched.configure(data_dir=tmp_path)
    sched.start()
    try:
        sched.modify_job("sweep.hangs", next_run_time=datetime.now(UTC))
        await _wait_for(lambda: (s := sched.job_state("sweep.hangs")) and s.last_status == "failed")
        state = sched.job_state("sweep.hangs")
    finally:
        sched.shutdown()

    assert state.last_error.startswith("JobTimeoutError")
    assert state.retry_at is None  # its schedule is the retry


async def test_a_restart_never_starts_a_job_beside_its_still_running_run(sched, tmp_path):
    """A calendar job has no other guard (an every job also has _running):
    its run in flight at shutdown is carried across the restart as stuck."""
    release = threading.Event()
    starts: list[float] = []

    @sched.interval(id="sweep.long", seconds=30)
    def long() -> None:
        starts.append(time.monotonic())
        release.wait(10)

    sched.configure(data_dir=tmp_path)
    sched.start()
    try:
        sched.modify_job("sweep.long", next_run_time=datetime.now(UTC))
        await _wait_for(lambda: starts)
        sched.shutdown()
        sched.start()  # the same scheduler, restarted in-process
        sched.modify_job("sweep.long", next_run_time=datetime.now(UTC))
        await asyncio.sleep(0.5)
        count = len(starts)
    finally:
        release.set()
        sched.shutdown()

    assert count == 1


async def test_a_restart_without_configure_still_fires_calendar_jobs(sched, tmp_path):
    ran: list[str] = []

    @sched.interval(id="sweep.again", seconds=30)
    def sweep() -> None:
        ran.append("ran")

    sched.configure(data_dir=tmp_path)
    sched.start()
    sched.shutdown()
    sched.start()
    try:
        sched.modify_job("sweep.again", next_run_time=datetime.now(UTC))
        await _wait_for(lambda: ran)
    finally:
        sched.shutdown()

    assert ran == ["ran"]


async def test_on_runtime_awaits_a_coroutine_on_the_runtime_loop(sched, tmp_path):
    """The async bridge: the job stays on the scheduler's loop, the coroutine
    runs on the runtime's, and a slow one is cancelled at its timeout."""
    loop_thread = threading.get_ident()
    results: list[object] = []
    cancelled = threading.Event()

    async def where() -> int:
        await asyncio.sleep(0)
        return threading.get_ident()

    async def never() -> None:
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    @sched.every(id="job.bridged.async", period=timedelta(days=1), check_every=FAST)
    async def bridged(ctx: JobContext) -> None:
        results.append(threading.get_ident() == loop_thread)  # the job itself: not on it
        results.append(await ctx.on_runtime(where()))
        try:
            await ctx.on_runtime(never(), timeout=0.1)
        except TimeoutError as exc:
            results.append(type(exc).__name__)

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: len(results) == 3)
        await _wait_for(cancelled.is_set)
    finally:
        sched.shutdown()

    assert results == [False, loop_thread, "TimeoutError"]


async def test_a_retry_wait_is_cancelled_with_the_run(sched, tmp_path):
    """The backoff between attempts is an awaited sleep, so the time limit
    ends it there: no attempt starts after the run has timed out."""
    attempts: list[float] = []

    @sched.every(id="job.backoff", period=timedelta(days=1), check_every=FAST, max_attempts=5,
                 retry_min_wait=5, retry_max_wait=5, timeout=timedelta(seconds=0.2))
    async def flaky() -> None:
        attempts.append(time.monotonic())
        raise RetryableTaskError("transient")

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: (s := sched.job_state("job.backoff")) and s.last_status == "failed")
        state = sched.job_state("job.backoff")
    finally:
        sched.shutdown()

    assert len(attempts) == 1
    assert state.last_error.startswith("JobTimeoutError")


# ── a bad state row, a failing loop ──────────────────────────────────────


def test_a_timestamp_without_an_offset_is_read_as_utc(tmp_path):
    """What a hand edit writes ("2026-01-01 00:00:00"). Read as naive, it
    cannot be compared with now, and every due-check for that job raises."""
    store = JobStateStore(tmp_path / constants_module.JOB_STORE_FILENAME)
    store.ensure_declared(frozenset({"edited"}))
    _set_state(tmp_path, "edited", last_finished_at="2026-01-01 00:00:00")

    state = store.get("edited")

    assert state.last_finished_at == datetime(2026, 1, 1, tzinfo=UTC)
    assert store.all()[0].last_finished_at == datetime(2026, 1, 1, tzinfo=UTC)


def test_an_unreadable_row_reads_as_never_ran(tmp_path):
    """Garbage in a column is "unknown", not an exception: the job is then
    due, runs, and its next record rewrites the row."""
    store = JobStateStore(tmp_path / constants_module.JOB_STORE_FILENAME)
    store.ensure_declared(frozenset({"edited"}))
    _set_state(
        tmp_path,
        "edited",
        last_finished_at="yesterday",
        retry_at="soon",
        retry_remaining="lots",
        consecutive_failures="many",
    )

    state = store.get("edited")

    assert state.last_finished_at is None
    assert state.retry_at is None
    assert state.retry_remaining is None
    assert state.consecutive_failures == 0


async def test_a_hand_edited_row_does_not_stop_the_job_running(sched, tmp_path):
    ran: list[str] = []

    @sched.every(id="job.edited", period=timedelta(days=1), check_every=FAST)
    def job() -> None:
        ran.append("ran")

    _started(
        sched,
        tmp_path,
        states={"job.edited": {"last_status": "succeeded", "last_finished_at": "2026-01-01 00:00:00"}},
    )
    try:
        await _wait_for(lambda: ran)
        await _wait_recorded(sched, "job.edited")
    finally:
        sched.shutdown()

    assert ran == ["ran"]


async def test_a_failing_loop_backs_off_instead_of_spinning(sched, tmp_path, monkeypatch):
    """Whatever broke one pass of the scheduler's loop will break the next:
    retried at once it logs thousands of tracebacks a second. It waits, longer
    each time, and still stops when asked."""
    monkeypatch.setattr(session_module, "LOOP_ERROR_BACKOFF_SECONDS", 0.2)
    passes: list[float] = []

    def broken(self, only=None) -> None:
        passes.append(time.monotonic())
        if len(passes) == 3:  # then a minute's wait: a late stop cannot pass as prompt
            monkeypatch.setattr(session_module, "LOOP_ERROR_BACKOFF_SECONDS", 60.0)
        raise RuntimeError("the due check is broken")

    monkeypatch.setattr(session_module._Session, "_check_every_jobs", broken)

    @sched.every(id="job.any", period=timedelta(days=1), check_every=FAST)
    def job() -> None: ...

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: len(passes) >= 3, timeout=10)
    finally:
        stopping = time.monotonic()
        sched.shutdown()
        stop_seconds = time.monotonic() - stopping

    assert passes[1] - passes[0] >= 0.19 and passes[2] - passes[1] >= 0.38  # the doubling backoff
    assert len(passes) == 3 and not sched.running
    assert stop_seconds < budget(10)  # a backing-off loop still hears the stop


async def test_one_job_that_cannot_be_checked_does_not_stop_the_others(
    sched, tmp_path, monkeypatch
):
    ran: list[str] = []

    @sched.every(id="job.bad", period=timedelta(days=1), check_every=FAST)
    def bad() -> None:
        ran.append("bad")

    @sched.every(id="job.good", period=timedelta(days=2), check_every=FAST)
    def good() -> None:
        ran.append("good")

    real_is_due = runner_module.is_due

    def is_due(policy, state, now):
        if policy.period == timedelta(days=1):
            raise RuntimeError("cannot tell whether job.bad is due")
        return real_is_due(policy, state, now)

    monkeypatch.setattr(runner_module, "is_due", is_due)
    monkeypatch.setattr(session_module, "is_due", is_due)
    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: ran)
        await _wait_recorded(sched, "job.good")
    finally:
        sched.shutdown()

    assert ran == ["good"]


async def test_one_job_that_cannot_be_caught_up_does_not_stop_the_start(
    tmp_path, registry, monkeypatch
):
    """Catch-up reads each cron job's row at start. One that cannot be read
    used to fail the whole start, and with it every scheduled job."""
    ran: list[str] = []
    first = AppScheduler()
    _declare_nightly(first, ran)

    @first.cron(id="broken", hour=4)
    def broken() -> None:
        ran.append("broken")

    async with running(first, tmp_path):
        pass
    now = datetime.now(UTC)
    for job_id in ("nightly", "broken"):
        _set_state(
            tmp_path,
            job_id,
            declared_at=now - timedelta(days=3),
            last_finished_at=now - timedelta(days=2),
        )

    shared_module._registry.clear()
    second = AppScheduler()
    _declare_nightly(second, ran)

    @second.cron(id="broken", hour=4)
    def broken_again() -> None:
        ran.append("broken")

    real_get = JobStateStore.get

    def get(self, job_id):
        if job_id == "broken":
            raise sqlite3.OperationalError("database disk image is malformed")
        return real_get(self, job_id)

    monkeypatch.setattr(JobStateStore, "get", get)
    async with running(second, tmp_path):
        await _wait_for(lambda: ran)
        await asyncio.sleep(0.1)

    assert ran == ["ran"]  # nightly caught up; the start did not fail


# ── the watchdog never waits on the runtime's loop ───────────────────────


async def test_the_watchdog_never_waits_for_a_run_that_is_recording(sched, tmp_path):
    """The watchdog runs on the runtime's loop, the one that serves chats. A
    run's lock is held across its SQLite writes, so the watchdog must not wait
    for it: it looks again at its next tick instead."""
    release = threading.Event()

    @sched.every(id="job.hangs", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.1))
    def hangs() -> None:
        release.wait(10)

    _started(sched, tmp_path)  # no runtime loop: no watchdog timer, checked by hand
    held, free = threading.Event(), threading.Event()
    try:
        await _wait_for(lambda: sched._session is not None and sched._session.current is not None)
        session = sched._session
        run = session.current
        # An earlier look, as the timer makes every few seconds: it posts the
        # beat this frozen loop never answers.
        sched.check_health()
        await asyncio.sleep(0.1 + watchdog_module.WATCHDOG_MARGIN_SECONDS + 0.1)  # well past its limit

        def hold() -> None:
            with run.token.lock:  # as a run does while it records its outcome
                held.set()
                free.wait(5)

        holder = threading.Thread(target=hold)
        holder.start()
        held.wait(2)

        started = time.monotonic()
        sched.check_health()
        waited = time.monotonic() - started
        abandoned_while_held = run.token.abandoned
        replaced_while_held = sched._session is not session

        free.set()
        holder.join(2)
        sched.check_health()  # the next tick
        abandoned_after = run.token.abandoned
    finally:
        free.set()
        release.set()
        sched.shutdown()

    assert waited < 0.2
    assert abandoned_while_held is False
    assert replaced_while_held is False
    assert abandoned_after is True


def _slow_session_start(monkeypatch, *, fail: BaseException | None = None) -> threading.Event:
    """Hold a starting session at catch-up until the returned event is set,
    then let it finish (or raise ``fail``)."""
    monkeypatch.setattr(lifecycle_module, "START_READY_TIMEOUT_SECONDS", 0.1)
    go = threading.Event()
    real = AppScheduler._on_session_started

    def slow(self, session, carried):
        go.wait(5)
        if fail is not None:
            raise fail
        real(self, session, carried)

    monkeypatch.setattr(AppScheduler, "_on_session_started", slow)
    return go


async def test_a_scheduler_slow_to_start_does_not_claim_it_started(sched, tmp_path, monkeypatch):
    """start() waits for catch-up, but not for ever. Past the wait it must
    not log scheduler_started for a scheduler that is not ready: it says it
    is slow, and the session reports its own start when it gets there."""
    from structlog.testing import capture_logs

    go = _slow_session_start(monkeypatch)
    with capture_logs() as logs:
        began = time.monotonic()
        sched.configure(data_dir=tmp_path)
        sched.start()
        waited = time.monotonic() - began
        before = [entry["event"] for entry in logs]
        go.set()
        try:
            await _wait_for(lambda: any(e["event"] == "scheduler_started" for e in logs))
            started = next(e for e in logs if e["event"] == "scheduler_started")
            running = sched.running
        finally:
            sched.shutdown()

    assert waited < 1.0
    assert "scheduler_slow_to_start" in before
    assert "scheduler_started" not in before
    assert started["late"] is True
    assert running


async def test_a_start_that_fails_after_the_wait_is_reported(sched, tmp_path, monkeypatch):
    """Nobody is waiting for a session that fails after start() gave up on
    it, so it reports the failure itself rather than die unnoticed."""
    from structlog.testing import capture_logs

    go = _slow_session_start(monkeypatch, fail=RuntimeError("the state file is unusable"))
    with capture_logs() as logs:
        sched.configure(data_dir=tmp_path)
        sched.start()  # returns after the wait; no error to raise yet
        go.set()
        try:
            await _wait_for(lambda: any(e["event"] == "scheduler_start_failed" for e in logs))
            await _wait_for(lambda: not sched.running)
        finally:
            sched.shutdown()

    failed = next(e for e in logs if e["event"] == "scheduler_start_failed")
    assert failed["log_level"] == "error"
    assert "the state file is unusable" in failed["error"]
    assert not any(e["event"] == "scheduler_started" for e in logs)


# ── metrics, the registry and direct calls across threads ────────────────


async def test_configure_says_which_thread_metrics_are_delivered_on(sched, tmp_path):
    """Without the runtime's loop, samples reach the sink on the scheduler's
    thread, so the sink must be thread-safe. The start-up line says which."""
    from structlog.testing import capture_logs

    class Sink:
        def counter(self, name, value, tags) -> None: ...

        def histogram(self, name, value, tags) -> None: ...

    with capture_logs() as logs:
        sched.configure(data_dir=tmp_path)
        no_sink = logs[-1]["metrics_delivery"]
        sched.configure(data_dir=tmp_path, metrics=Sink())
        without_loop = logs[-1]["metrics_delivery"]
        sched.configure(data_dir=tmp_path, metrics=Sink(), loop=asyncio.get_running_loop())
        with_loop = logs[-1]["metrics_delivery"]

    assert (without_loop, with_loop, no_sink) == ("scheduler_thread", "runtime_loop", "none")


class _WatchedRegistry(dict):
    """A registry that notes every iteration made without the registry lock:
    a module imported late declares a job from its own thread, and a dict
    that grows while another thread iterates it raises."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.unguarded: list[str] = []
        self.guarded = 0

    def _note(self, how: str) -> None:
        if shared_module._registry_lock.locked():
            self.guarded += 1
        else:
            self.unguarded.append(how)

    def items(self):
        self._note("items")
        return super().items()

    def values(self):
        self._note("values")
        return super().values()

    def keys(self):
        self._note("keys")
        return super().keys()

    def __iter__(self):
        self._note("iter")
        return super().__iter__()


async def test_the_registry_is_only_iterated_under_its_lock(sched, tmp_path):
    ran: list[str] = []
    watched = _WatchedRegistry()
    original = shared_module._registry
    shared_module._registry = watched
    try:

        @sched.every(id="job.first", period=timedelta(days=1), check_every=FAST)
        def first() -> None:
            ran.append("first")

        @sched.cron(id="job.nightly", hour=3)
        def nightly() -> None: ...

        _started(sched, tmp_path)
        try:
            await _wait_for(lambda: ran)

            @sched.every(id="job.late", period=timedelta(days=1), check_every=FAST)
            def late() -> None:  # declared after start, as a late import does
                ran.append("late")

            sched.nudge("turn_finished")
            runner_module.registered_ids()
            await _wait_for(lambda: "late" in ran)
        finally:
            sched.shutdown()
    finally:
        shared_module._registry = original

    assert watched.unguarded == []
    assert watched.guarded > 0  # the tick, the nudge and the start all went through it


async def test_cron_and_interval_declarations_are_only_iterated_under_the_lock(sched, tmp_path):
    """A start and its catch-up read the cron and interval declarations,
    the catch-up on the scheduler's thread, while a module imported late may
    add one from its own thread."""
    watched = _WatchedRegistry()
    sched._declarations = watched

    @sched.cron(id="job.nightly", hour=3)
    def nightly() -> None: ...

    _started(sched, tmp_path)
    try:

        @sched.interval(id="job.late", hours=1)
        def late() -> None: ...  # declared after start, as a late import does

    finally:
        sched.shutdown()
    sched.start()  # a second start catches up again, with the late job
    sched.shutdown()

    assert watched.unguarded == []
    assert set(watched) == {"job.nightly", "job.late"}
    assert watched.guarded >= 4  # two starts, two catch-ups

async def test_a_direct_run_does_not_start_a_job_that_is_already_running(sched, registry):
    """run_registered is public and may be awaited directly. One run of a job
    at a time holds for that path too, not only for runs the scheduler starts."""
    started = asyncio.Event()
    finish = asyncio.Event()
    runs: list[str] = []

    @sched.cron(id="job.slow", hour=1)
    async def slow() -> None:
        runs.append("run")
        started.set()
        await finish.wait()

    first = asyncio.create_task(run_registered("job.slow"))
    try:
        await started.wait()
        # Returns at once: the job is running. (Unguarded, it would start a
        # second run and wait on it.)
        await asyncio.wait_for(run_registered("job.slow"), 2)
    finally:
        finish.set()
        await first
    await run_registered("job.slow")  # free again once the first has ended

    assert runs == ["run", "run"]


async def test_a_direct_run_and_a_due_check_share_one_guard(sched, tmp_path):
    started = asyncio.Event()
    finish = asyncio.Event()
    runs: list[str] = []

    @sched.every(id="job.every", period=timedelta(days=1))
    async def job() -> None:
        runs.append("run")
        started.set()
        await finish.wait()

    sched.configure(data_dir=tmp_path)
    due = asyncio.create_task(run_if_due("job.every"))
    try:
        await started.wait()
        await asyncio.wait_for(run_registered("job.every"), 2)  # the due run holds the job
    finally:
        finish.set()
        await due

    assert runs == ["run"]


# ── a state file that cannot be opened, or cannot be written ─────────────


def test_a_corrupt_state_file_is_set_aside_and_replaced(sched, tmp_path):
    """The file holds only last outcomes. Left in place it fails configure()
    identically on every start, and with no UI nobody would know why
    maintenance stopped."""
    path = tmp_path / constants_module.JOB_STORE_FILENAME
    path.write_bytes(b"this is not a database" * 64)

    sched.configure(data_dir=tmp_path)

    assert shared_module._state_store.all() == []  # a working, empty store
    assert (tmp_path / (constants_module.JOB_STORE_FILENAME + ".corrupt")).read_bytes().startswith(b"this is")


def test_a_locked_state_file_is_not_mistaken_for_a_corrupt_one(tmp_path, monkeypatch):
    path = tmp_path / constants_module.JOB_STORE_FILENAME
    JobStateStore(path).ensure_declared(frozenset({"kept"}))

    def locked(self):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(JobStateStore, "_connect", locked)
    with pytest.raises(sqlite3.OperationalError):
        JobStateStore(path)
    monkeypatch.undo()

    assert not (tmp_path / (constants_module.JOB_STORE_FILENAME + ".corrupt")).exists()
    assert [state.job_id for state in JobStateStore(path).all()] == ["kept"]


async def test_a_job_whose_outcome_cannot_be_written_does_not_run_every_tick(
    sched, tmp_path, monkeypatch
):
    """A full disk or a read-only file: the finish is never recorded, so the
    state table says the job is still due at every check. A daily job must
    not become a once-a-tick job just when the disk is full."""
    runs: list[float] = []

    def unwritable(self, *args, **kwargs):
        raise sqlite3.OperationalError("attempt to write a readonly database")

    for name in ("record_started", "record_succeeded", "record_failed", "record_unchanged"):
        monkeypatch.setattr(JobStateStore, name, unwritable)

    @sched.every(id="job.daily", period=timedelta(days=1), check_every=FAST)
    def job() -> None:
        runs.append(time.monotonic())

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: runs)
        await asyncio.sleep(0.5)  # ten more checks
    finally:
        sched.shutdown()

    assert len(runs) == 1


async def test_a_failed_job_whose_outcome_cannot_be_written_waits_its_retry(
    sched, tmp_path, monkeypatch
):
    runs: list[float] = []

    def unwritable(self, *args, **kwargs):
        raise sqlite3.OperationalError("database or disk is full")

    for name in ("record_started", "record_succeeded", "record_failed", "record_unchanged"):
        monkeypatch.setattr(JobStateStore, name, unwritable)

    @sched.every(id="job.fails", period=timedelta(days=1), check_every=FAST,
                 retry_after=timedelta(seconds=0.4))
    def job() -> None:
        runs.append(time.monotonic())
        raise RuntimeError("no")

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: len(runs) >= 2)
    finally:
        sched.shutdown()

    assert runs[1] - runs[0] >= 0.35  # its retry_after, not the next tick


# ── a session that fails, a job that exits ───────────────────────────────


async def test_a_failed_prune_does_not_fail_the_start(sched, tmp_path, monkeypatch):
    """Pruning stale rows is housekeeping of the housekeeping. One transient
    SQLite error there used to fail the start, and with it every job."""
    ran: list[str] = []

    def locked(self, keep):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(JobStateStore, "remove_except", locked)

    @sched.every(id="job.any", period=timedelta(days=1), check_every=FAST)
    def job() -> None:
        ran.append("ran")

    _started(sched, tmp_path)
    try:
        await _wait_for(lambda: ran)
    finally:
        sched.shutdown()

    assert ran == ["ran"]


async def test_a_replacement_session_that_fails_to_start_says_so(sched, tmp_path, monkeypatch):
    """Nobody waits for the session the watchdog starts in place of a frozen
    one. If it fails to start it must not die without a word."""
    from structlog.testing import capture_logs

    release = threading.Event()
    prunes: list[int] = []
    real_started = AppScheduler._on_session_started
    real_prune = AppScheduler.prune_orphans

    def started(self, session, carried):
        if carried:
            raise RuntimeError("the replacement cannot start")
        real_started(self, session, carried)

    def prune(self):
        prunes.append(1)
        return real_prune(self)

    monkeypatch.setattr(AppScheduler, "_on_session_started", started)
    monkeypatch.setattr(AppScheduler, "prune_orphans", prune)

    @sched.every(id="job.hangs", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.2))
    def hangs() -> None:
        release.wait(10)

    with capture_logs() as logs:
        _started(sched, tmp_path, loop=asyncio.get_running_loop())
        try:
            await _wait_for(lambda: any(e["event"] == "scheduler_start_failed" for e in logs))
        finally:
            release.set()
            sched.shutdown()

    failed = next(e for e in logs if e["event"] == "scheduler_start_failed")
    assert failed["log_level"] == "error"
    assert "the replacement cannot start" in failed["error"]
    assert prunes == [1]  # the first start only


async def test_a_replacement_session_does_not_prune_again(sched, tmp_path, monkeypatch):
    release = threading.Event()
    after: list[str] = []
    prunes: list[int] = []
    real_prune = AppScheduler.prune_orphans

    def prune(self):
        prunes.append(1)
        return real_prune(self)

    monkeypatch.setattr(AppScheduler, "prune_orphans", prune)

    @sched.every(id="job.hangs", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.2))
    def hangs() -> None:
        release.wait(10)

    @sched.every(id="job.after", period=timedelta(days=1), check_every=FAST)
    def later() -> None:
        after.append("ran")

    _started(
        sched,
        tmp_path,
        loop=asyncio.get_running_loop(),
        states={"job.after": {"last_status": "succeeded",
                              "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: after)  # ran on the replacement
    finally:
        release.set()
        sched.shutdown()

    assert prunes == [1]


async def test_a_job_that_exits_does_not_take_the_scheduler_with_it(sched, tmp_path):
    """sys.exit() in a job raises SystemExit, which asyncio lets through a
    task and out of the loop: the scheduler's thread ended, silently."""
    after: list[str] = []

    @sched.every(id="job.exits", period=timedelta(days=1), check_every=FAST)
    def exits() -> None:
        raise SystemExit(3)

    @sched.every(id="job.after", period=timedelta(days=1), check_every=FAST)
    def later() -> None:
        after.append("ran")

    _started(
        sched,
        tmp_path,
        states={"job.after": {"last_status": "succeeded",
                              "last_finished_at": datetime.now(UTC) - timedelta(days=1, hours=1)}},
    )
    try:
        await _wait_for(lambda: after)
        state = sched.job_state("job.exits")
        running = sched.running
    finally:
        sched.shutdown()

    assert running
    assert state.last_status == "failed"
    assert state.last_error.startswith("SystemExit")


def test_a_finish_time_in_the_future_does_not_park_the_job():
    """A clock set back, or a hand edit: measured from a finish that has not
    happened yet, the job would not be due for as long as the error is big."""
    now = datetime.now(UTC)
    policy = contracts_module.EveryPolicy(period=timedelta(days=1), retry_after=timedelta(hours=1))
    state = job_state_module.JobState(
        job_id="job", last_status="succeeded", last_finished_at=now + timedelta(days=3650)
    )

    assert runner_module.is_due(policy, state, now) is True


# ── one bad schedule must not stop the others ────────────────────────────


@pytest.mark.parametrize(
    "fields",
    [
        {"hour": 25},
        {"minute": 61},
        {"month": 13},
        {"day_of_week": "funday"},
        {"hour": "3-"},
    ],
)
def test_an_impossible_cron_field_is_refused_at_declaration(sched, registry, fields):
    """APScheduler only checks a field when the job is added, at start: there
    the error stopped every job from being scheduled."""
    with pytest.raises(TaskRegistrationError, match="not a cron schedule"):
        sched.cron(id="bad.cron", **fields)

    assert "bad.cron" not in registry


def test_valid_cron_fields_are_still_accepted(sched, registry):
    @sched.cron(id="ok.cron", day_of_week="mon-fri", hour="3,15", minute="*/20")
    def job() -> None: ...

    assert "ok.cron" in registry


async def test_a_job_the_scheduler_cannot_add_does_not_stop_the_others(
    sched, tmp_path, monkeypatch
):
    """Nothing declared is expected to be refused at start any more (fields
    are checked at declaration, no job names a timezone). If APScheduler
    refuses one anyway, only that job is left out."""
    from structlog.testing import capture_logs

    @sched.cron(id="refused.job", hour=3)
    def refused_job() -> None: ...

    @sched.cron(id="good.cron", hour=3)
    def good() -> None: ...

    @sched.interval(id="good.interval", minutes=5)
    def also_good() -> None: ...

    add_job = sched._scheduler.add_job

    def refusing(*args, **kwargs):
        if kwargs.get("id") == "refused.job":
            raise ValueError("APScheduler will not have it")
        return add_job(*args, **kwargs)

    monkeypatch.setattr(sched._scheduler, "add_job", refusing)

    with capture_logs() as logs:
        async with running(sched, tmp_path):
            is_running = sched.running
            scheduled = {job.id for job in sched.get_jobs()}

    assert is_running
    assert scheduled == {"good.cron", "good.interval"}
    refused = [entry for entry in logs if entry["event"] == "scheduler_job_not_scheduled"]
    assert [entry["job_id"] for entry in refused] == ["refused.job"]
    assert refused[0]["log_level"] == "error"


# ── a run cancelled from outside the scheduler ───────────────────────────


@pytest.mark.parametrize("how", ["task_cancelled", "raises_cancelled"])
async def test_a_run_cancelled_from_outside_is_a_failed_run(sched, tmp_path, how):
    """A cancelled ctx.on_runtime call, or an awaited task that was cancelled,
    ends the run with a CancelledError the scheduler never asked for. Nothing
    recorded it, so the row still said "due": a daily job ran at every check,
    with no trace in the table, the logs or the metrics."""
    from structlog.testing import capture_logs

    runs: list[int] = []
    samples: list[tuple[str, str]] = []

    class Sink:
        def counter(self, name, value, tags):
            samples.append(("counter", tags["status"]))

        def histogram(self, name, value, tags):
            samples.append(("histogram", tags["status"]))

    @sched.every(id="job.cancelled", period=timedelta(days=1), check_every=FAST)
    async def job() -> None:
        runs.append(1)
        if how == "raises_cancelled":
            raise asyncio.CancelledError
        asyncio.current_task().cancel()
        await asyncio.sleep(0)

    with capture_logs() as logs:
        _started(sched, tmp_path, metrics=Sink())
        try:
            await _wait_for(lambda: runs)
            await asyncio.sleep(FAST.total_seconds() * 12)  # a dozen more checks
            state = sched.job_state("job.cancelled")
        finally:
            sched.shutdown()

    assert runs == [1]  # not once per check
    assert state.last_status == "failed"
    assert state.last_error.startswith("CancelledError")
    assert state.last_finished_at is not None
    assert state.retry_remaining == job_state_module.DEFAULT_RETRY_BUDGET - 1
    failed = [entry for entry in logs if entry["event"] == "scheduler_job_failed"]
    assert [entry["job_id"] for entry in failed] == ["job.cancelled"]
    assert failed[0]["error_type"] == "CancelledError"
    assert ("histogram", "failed") in samples


async def test_a_run_cancelled_by_shutdown_is_not_recorded_as_failed(sched, tmp_path):
    """Stopping the runtime mid-run is not the job's failure: the row stays
    as it was, so the job is simply due again at the next start."""
    entered = threading.Event()

    @sched.every(id="job.interrupted", period=timedelta(days=1), check_every=FAST)
    async def job() -> None:
        entered.set()
        await asyncio.sleep(30)

    _started(sched, tmp_path)
    try:
        await _wait_for(entered.is_set)
    finally:
        sched.shutdown()

    state = sched.job_state("job.interrupted")
    assert state.last_status == "running"
    assert state.last_error is None


# ── the watchdog: a frozen loop is observed, a dead session is revived ───


async def test_an_overdue_run_on_a_loop_that_answers_is_cancelled_not_abandoned(sched, tmp_path):
    """The watchdog used to infer a frozen loop from the clock alone: a run
    past its limit that the loop had not cancelled yet. After a clock jump (a
    laptop waking) that is a healthy loop whose own timer has not fired: it
    was logged as blocking and its session replaced. The watchdog now asks
    the loop; one that answers is woken, and cancels the run itself."""
    from structlog.testing import capture_logs

    cancelled = threading.Event()
    entered = threading.Event()

    # A slow tick and a long limit: left alone, the loop sleeps for a minute.
    @sched.every(id="job.awaits", period=timedelta(days=1),
                 check_every=timedelta(seconds=60), timeout=timedelta(seconds=60))
    async def awaits() -> None:
        entered.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    _started(sched, tmp_path)  # no runtime loop: the watchdog is called by hand
    with capture_logs() as logs:
        try:
            await _wait_for(entered.is_set)
            session = sched._session
            run = session.current
            sched.check_health()  # a look while all is well
            await asyncio.sleep(0.1)
            run.deadline = time.monotonic() - 60  # the clock jumped: long overdue
            sched.check_health()
            replaced = sched._session is not session
            await _wait_for(cancelled.is_set)
            await _wait_for(lambda: sched.job_state("job.awaits").last_status == "failed")
            state = sched.job_state("job.awaits")
            still_the_same_session = sched._session is session
        finally:
            sched.shutdown()

    assert replaced is False
    assert still_the_same_session
    assert state.last_error.startswith("JobTimeoutError")
    timed_out = [entry for entry in logs if entry["event"] == "scheduler_job_timed_out"]
    assert len(timed_out) == 1
    assert "blocking" not in timed_out[0]


async def test_a_session_that_dies_is_started_again(sched, tmp_path, monkeypatch):
    """Nothing restarted the scheduler once a start had been reported as
    successful: a session that failed late, or whose loop ended, left the
    runtime without maintenance until its next restart."""
    from structlog.testing import capture_logs

    monkeypatch.setattr(watchdog_module, "REVIVE_BACKOFF_SECONDS", 0.3)
    ran: list[str] = []

    @sched.every(id="job", period=timedelta(days=1), check_every=FAST)
    def job() -> None:
        ran.append(threading.current_thread().name)

    _started(sched, tmp_path)
    with capture_logs() as logs:
        try:
            await _wait_for(lambda: ran)
            first = sched._session
            first.request_stop()  # the session ends, as one that failed late does
            await _wait_for(lambda: not first.thread.is_alive())
            assert not sched.running

            sched.check_health()  # the watchdog's next look
            await _wait_for(lambda: sched.running)
            second = sched._session

            # A session that keeps dying is not restarted in a tight loop.
            second.request_stop()
            await _wait_for(lambda: not second.thread.is_alive())
            sched.check_health()
            revived_at_once = sched.running
            await asyncio.sleep(0.4)
            sched.check_health()
            await _wait_for(lambda: sched.running)
        finally:
            sched.shutdown()

    assert second is not first
    assert revived_at_once is False
    died = [entry for entry in logs if entry["event"] == "scheduler_session_died"]
    assert len(died) == 2


async def test_the_watchdog_timer_revives_a_dead_session_unasked(sched, tmp_path):
    """The same, with the real timer on the runtime's loop doing the looking."""
    ran: list[int] = []

    @sched.every(id="job", period=timedelta(days=1), check_every=FAST)
    def job() -> None:
        ran.append(1)

    _started(sched, tmp_path, loop=asyncio.get_running_loop())
    try:
        await _wait_for(lambda: ran)
        first = sched._session
        first.request_stop()
        await _wait_for(lambda: sched._session is not first and sched.running)
        revived = sched._session
    finally:
        sched.shutdown()

    assert revived is not first
    assert not sched.running


async def test_a_stopped_scheduler_is_not_revived(sched, tmp_path):
    @sched.every(id="job", period=timedelta(days=1), check_every=FAST)
    def job() -> None: ...

    _started(sched, tmp_path)
    sched.shutdown()

    sched.check_health()
    await asyncio.sleep(0.1)

    assert not sched.running
    assert sched._session is None


async def test_a_replacement_that_cannot_start_is_tried_again(sched, tmp_path, monkeypatch):
    """The watchdog had dropped the frozen session before it started the
    replacement: if that raised, there was no session and nothing to retry."""
    monkeypatch.setattr(watchdog_module, "REVIVE_BACKOFF_SECONDS", 0.05)
    release = threading.Event()

    @sched.every(id="job.hangs", period=timedelta(days=1), check_every=FAST,
                 timeout=timedelta(seconds=0.1))
    def hangs() -> None:
        release.wait(10)

    _started(sched, tmp_path)
    start_session = sched._start_session
    calls: list[int] = []

    def failing_once(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("no thread to be had")
        return start_session(**kwargs)

    monkeypatch.setattr(sched, "_start_session", failing_once)
    try:
        await _wait_for(lambda: sched._session is not None and sched._session.current is not None)
        frozen = sched._session
        sched.check_health()  # a look before it is overdue: the loop does not answer
        await asyncio.sleep(0.1 + watchdog_module.WATCHDOG_MARGIN_SECONDS + 0.1)
        sched.check_health()  # frozen and overdue: replaced, and the start raises
        assert sched._session is None
        sched.check_health()  # the next look starts one
        await _wait_for(lambda: sched.running)
        replacement = sched._session
    finally:
        release.set()
        sched.shutdown()

    assert replacement is not frozen
    assert len(calls) == 2


# ── a state row that cannot be read, a host zone that cannot be found ────


async def test_a_state_row_that_cannot_be_read_means_not_now(sched, tmp_path, monkeypatch):
    """Read as "never ran", it made the job due: a job that had finished
    moments ago ran again whenever the read failed."""
    from structlog.testing import capture_logs

    runs: list[int] = []

    @sched.every(id="job", period=timedelta(days=1))
    def job() -> None:
        runs.append(1)

    sched.configure(data_dir=tmp_path)
    await run_if_due("job")
    assert runs == [1]

    def unreadable(job_id: str):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(shared_module._state_store, "get", unreadable)
    with capture_logs() as logs:
        await run_if_due("job")

    assert runs == [1]
    assert [entry["event"] for entry in logs] == ["scheduler_job_state_unavailable"]


async def test_a_host_zone_that_cannot_be_found_does_not_stop_the_scheduler(
    sched, tmp_path, monkeypatch
):
    """tzlocal raises on conflicting zone configuration, an unknown TZ value
    and some Windows zones. That failed configure(), on every retry: no
    scheduler at all. The rest of the runtime falls back; so does this."""
    import tzlocal
    from apscheduler.schedulers import base
    from structlog.testing import capture_logs

    def no_zone():
        raise LookupError("no usable timezone configuration")

    monkeypatch.setattr(tzlocal, "get_localzone", no_zone)
    monkeypatch.setattr(base, "get_localzone", no_zone)

    @sched.cron(id="nightly", hour=3)
    def nightly() -> None: ...

    with capture_logs() as logs:
        sched.configure(data_dir=tmp_path)  # no user zone either
        sched.start()
        try:
            is_running = sched.running
            offset = sched.get_job("nightly").trigger.timezone.utcoffset(datetime.now())
        finally:
            sched.shutdown()

    assert is_running
    assert offset == datetime.now().astimezone().utcoffset()
    configured = next(entry for entry in logs if entry["event"] == "scheduler_configured")
    assert configured["timezone_source"] == "host_offset"
    assert any(entry["event"] == "scheduler_timezone_unresolved" for entry in logs)


# ── scheduler.log ────────────────────────────────────────────────────────


@pytest.fixture
def scheduler_log(tmp_path):
    """The runtime's structlog chain with its log folder set, as
    create_runtime_app leaves it; the scheduler.log path to read."""
    import structlog
    from local_runtime.logging import configure_runtime_logging
    from local_runtime.runtime.log_files import set_feature_log_folder

    folder = tmp_path / "logs"
    folder.mkdir()
    configure_runtime_logging()
    set_feature_log_folder(folder)
    yield folder / "scheduler.log"
    set_feature_log_folder(None)
    structlog.contextvars.clear_contextvars()


def _events(log) -> list[str]:
    return [line.split("] ", 1)[1].split()[0] for line in log.read_text(encoding="utf-8").splitlines()]


async def test_the_schedulers_lines_and_a_jobs_own_go_to_scheduler_log(
    sched, tmp_path, scheduler_log, capsys
):
    """The scheduler's events, and what a job logs through its own module's
    logger, are written to scheduler.log; the runtime's lines stay in
    runtime.log (stdout)."""
    import structlog

    feature = structlog.get_logger("some.feature")

    @sched.every(id="feature.cleanup", period=timedelta(days=1), check_every=timedelta(seconds=1))
    def cleanup() -> None:
        feature.info("cleanup_done", removed=3)

    async with running(sched, tmp_path):
        await _wait_recorded(sched, "feature.cleanup")
        structlog.get_logger("local_runtime.chat").info("chat_turn_persisted")

    events = _events(scheduler_log)
    # start() logs scheduler_started once the scheduler is ready, by which time
    # its own thread may already have started a due job: only these two are ordered.
    assert events[0] == "scheduler_configured"
    assert "scheduler_started" in events
    assert (
        events.index("scheduler_job_started")
        < events.index("cleanup_done")
        < events.index("scheduler_job_finished")
    )
    assert "scheduler_stopped" in events
    assert "log_file" not in scheduler_log.read_text(encoding="utf-8")
    runtime_log = capsys.readouterr().out
    assert "chat_turn_persisted" in runtime_log
    assert "scheduler_" not in runtime_log and "cleanup_done" not in runtime_log


async def test_a_replacement_loop_still_writes_to_scheduler_log(sched, tmp_path, scheduler_log):
    """A job stuck in a blocking call: the watchdog's timeout and the new
    loop's lines, and the next job's, all reach scheduler.log."""
    import structlog

    release = threading.Event()

    @sched.every(
        id="a.stuck",
        period=timedelta(days=1),
        check_every=timedelta(seconds=1),
        timeout=timedelta(seconds=0.2),
    )
    def stuck() -> None:
        release.wait(5)

    @sched.every(id="b.after", period=timedelta(days=1), check_every=timedelta(seconds=1))
    def after() -> None:
        structlog.get_logger("some.feature").info("after_ran")

    sched.configure(data_dir=tmp_path, loop=asyncio.get_running_loop())
    sched.start()
    try:
        await _wait_recorded(sched, "b.after")
    finally:
        release.set()
        sched.shutdown()

    events = _events(scheduler_log)
    assert "scheduler_job_timed_out" in events
    assert events.index("scheduler_job_timed_out") < events.index("after_ran")
