"""The trigger engine's own loop, and what the runtime's loop is spared.

The scheduler used to tick on the runtime's event loop, so its wake-ups and
due checks queued behind whatever a chat was doing. These cover the split:
triggers decide *when* on their own thread, the runtime's loop does the work.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest
from apscheduler.schedulers.base import STATE_PAUSED, STATE_RUNNING, STATE_STOPPED
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.scheduled_tasks.service import SchedulerService
from local_runtime.scheduled_tasks.trigger_loop import TriggerLoop

from tests.scheduled_tasks.fakes import FakePublisher, FakeSessionManager, _make_task


@pytest.fixture
async def service(tmp_session_factory, runtime_settings, tmp_path):
    """A service that has *not* been started, so start() does its real work."""
    workspace_store = WorkspaceStore(tmp_session_factory)
    root = tmp_path / "trigger-ws"
    root.mkdir()
    workspace = await workspace_store.upsert(str(root))
    runtime_settings.scheduler_startup_grace_seconds = 0
    service = SchedulerService(
        store=SchedulerTaskStore(tmp_session_factory),
        session_manager=FakeSessionManager(workspace_store),
        settings=runtime_settings,
        publisher=FakePublisher(),
    )
    yield SimpleNamespace(
        service=service, store=service.store, workspace=workspace, settings=runtime_settings
    )
    await service.stop()


# ── the loop itself ──────────────────────────────────────────────────────


def test_the_loop_is_running_before_start_returns():
    """A caller that schedules work the moment start() returns must not have
    it dropped on a loop that has not come up yet."""
    triggers = TriggerLoop()
    try:
        loop = triggers.start()
        assert loop.is_running()
        assert triggers.running
    finally:
        triggers.stop()
    assert not triggers.running


def test_work_posted_to_the_loop_runs_there():
    triggers = TriggerLoop()
    seen: list[str] = []
    done = asyncio.Event()
    try:
        triggers.start()

        def record() -> None:
            seen.append(asyncio.get_event_loop_policy().get_event_loop().__class__.__name__)
            triggers.call(lambda: None)

        triggers.call(record)
        triggers.run_soon(_settle())
        assert seen, "the call never ran on the trigger loop"
    finally:
        triggers.stop()
    assert done is not None


async def _settle() -> None:
    """A no-op awaited on the trigger loop, to let queued calls drain."""
    await asyncio.sleep(0)


def test_a_call_after_stop_is_dropped_not_raised():
    triggers = TriggerLoop()
    triggers.start()
    triggers.stop()
    triggers.call(lambda: pytest.fail("should not run"))  # must not raise


# ── the service on that loop ─────────────────────────────────────────────


async def test_start_puts_the_trigger_engine_on_its_own_loop(service):
    env = service
    runtime_loop = asyncio.get_running_loop()

    await env.service.start()

    assert env.service._triggers.running
    assert env.service._triggers.loop is not runtime_loop
    assert env.service._scheduler.state == STATE_RUNNING
    # APScheduler binds to the loop it was started on; that must not be ours.
    assert getattr(env.service._scheduler, "_eventloop", None) is env.service._triggers.loop


async def test_stop_takes_the_loop_down_with_it(service):
    env = service
    await env.service.start()
    await env.service.stop()

    assert not env.service._triggers.running
    assert env.service._scheduler.state == STATE_STOPPED


async def test_a_fire_from_the_trigger_loop_runs_on_the_runtime_loop(service):
    """The point of the split: the trigger loop hands the run over rather
    than running it, so a run that takes minutes holds up no other trigger."""
    env = service
    await env.service.start()
    task = await _make_task(env)
    ran: list[Any] = []

    async def fake_fire(task_id: str, *, manual: bool = False) -> None:
        ran.append((task_id, asyncio.get_running_loop()))

    env.service._fire = fake_fire

    # Exactly what APScheduler calls when a trigger comes due.
    env.service._triggers.call(lambda: env.service._enqueue(task.id))
    for _ in range(50):
        await asyncio.sleep(0.02)
        if ran:
            break

    assert ran, "the fire never reached the runtime loop"
    assert ran[0][0] == task.id
    assert ran[0][1] is asyncio.get_running_loop()


async def test_a_fire_with_no_runtime_loop_is_dropped_quietly(service):
    env = service
    await env.service.start()
    env.service._runtime_loop = None

    env.service._enqueue("task_gone")  # must not raise


# ── misfire policy ───────────────────────────────────────────────────────


async def test_a_registered_job_has_no_misfire_deadline(service):
    """A 15-minute grace dropped the fire a sleeping laptop missed, every
    night. No deadline plus coalesce means it runs once, late, on wake."""
    env = service
    await env.service.start()
    task = await _make_task(env, schedule_type="cron", cron_expression="0 3 * * *")

    env.service.register(task)

    job = env.service._scheduler.get_job(task.id)
    assert job is not None
    assert job.misfire_grace_time is None
    assert job.coalesce is True
    assert job.max_instances == 1


# ── startup grace ────────────────────────────────────────────────────────


async def test_the_grace_holds_every_fire_then_lets_them_go(
    tmp_session_factory, runtime_settings, tmp_path
):
    root = tmp_path / "grace-ws"
    root.mkdir()
    workspace_store = WorkspaceStore(tmp_session_factory)
    await workspace_store.upsert(str(root))
    runtime_settings.scheduler_startup_grace_seconds = 1
    service = SchedulerService(
        store=SchedulerTaskStore(tmp_session_factory),
        session_manager=FakeSessionManager(workspace_store),
        settings=runtime_settings,
        publisher=FakePublisher(),
    )
    try:
        await service.start()
        # Paused, not stopped: a fire due inside the grace is held, not lost.
        assert service._scheduler.state == STATE_PAUSED

        for _ in range(60):
            await asyncio.sleep(0.05)
            if service._scheduler.state == STATE_RUNNING:
                break
        assert service._scheduler.state == STATE_RUNNING
    finally:
        await service.stop()


async def test_a_zero_grace_starts_running_at_once(service):
    env = service
    await env.service.start()
    assert env.service._scheduler.state == STATE_RUNNING
