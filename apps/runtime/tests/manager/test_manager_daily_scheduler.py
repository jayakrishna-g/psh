"""The existing application scheduler dispatches daily work onto Runtime."""

from __future__ import annotations

import asyncio
from datetime import timedelta

from local_runtime.event_bus.providers import get_session_manager
from local_runtime.manager.daily import manager_daily_rollover
from local_runtime.manager.scheduling import DAILY_JOB_ID
from local_runtime.scheduler.app_scheduler import AppScheduler
from tests.manager import test_manager_daily as daily_fixtures
from tests.scheduler import test_app_scheduler as scheduler_fixtures

runtime = daily_fixtures.runtime
daily_env = daily_fixtures.daily_env
registry = scheduler_fixtures.registry


async def test_one_system_job_catches_up_on_the_runtime_loop(runtime, daily_env, registry, tmp_path, monkeypatch):
    await daily_fixtures.append(runtime, daily_env)
    service = daily_env.service()
    monkeypatch.setattr(type(runtime.manager_thread), "daily", property(lambda _self: service), raising=False)
    app = AppScheduler()
    app.every(id=DAILY_JOB_ID, period=timedelta(days=1))(manager_daily_rollover)
    app.configure(
        data_dir=tmp_path / "application-scheduler", startup_grace=timedelta(0),
        loop=asyncio.get_running_loop(), dependency_overrides={get_session_manager: lambda: runtime},
    )
    app.start()
    try:
        async with asyncio.timeout(5):
            while (state := app.job_state(DAILY_JOB_ID)) is None or state.last_status != "succeeded":
                await asyncio.sleep(0.02)
        assert len(daily_env.calls) == 1
        assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 2
        assert set(registry) == {DAILY_JOB_ID}
    finally:
        app.shutdown()
