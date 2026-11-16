"""Failed daily summaries back off without losing automatic catch-up."""

from datetime import timedelta

import pytest
from local_runtime.manager.daily import DailySummary, ManagerDaily
from tests.manager import test_manager_daily as fixtures

runtime = fixtures.runtime
daily_env = fixtures.daily_env


@pytest.mark.parametrize("failure", ["empty", "oversized", "provider"])
async def test_failed_summary_backs_off_across_service_instances_then_recovers(runtime, daily_env, monkeypatch, failure):
    await fixtures.append(runtime, daily_env)
    attempts = []
    history_reads = []
    read_history = runtime.message_store.read_ui_history

    async def tracked_history(**kwargs):
        history_reads.append(kwargs)
        return await read_history(**kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", tracked_history)

    async def summarize(request):
        attempts.append(request)
        if len(attempts) == 1:
            if failure == "provider":
                raise RuntimeError("temporary provider failure")
            return DailySummary(markdown="" if failure == "empty" else "x" * 200001, recap="recap")
        return DailySummary(markdown="Recovered daily summary", recap="Preserved previous context")

    with pytest.raises(RuntimeError if failure == "provider" else ValueError):
        await daily_env.service(summarize=summarize).run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    reads_after_failure = len(history_reads)

    deferred = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=1),
    )
    assert deferred["status"] == "deferred"
    assert deferred["reason"] == "summary_backoff"
    assert len(attempts) == 1
    assert len(history_reads) == reads_after_failure
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1

    recovered = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=5),
    )
    assert recovered["status"] == "completed"
    assert recovered["day"] == "2026-10-28"
    assert len(attempts) == 2
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 2


@pytest.mark.parametrize("change", ["model", "privacy", "history", "timezone"])
async def test_changed_summary_inputs_allow_retry_during_cooldown(runtime, daily_env, change):
    await fixtures.append(runtime, daily_env)
    attempts = []

    async def summarize(request):
        attempts.append(request)
        return DailySummary(markdown="" if len(attempts) == 1 else "Daily summary", recap="Preserved context")

    with pytest.raises(ValueError):
        await daily_env.service(summarize=summarize).run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    before_change = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=1),
    )
    assert before_change["status"] == "deferred"

    if change == "history":
        await fixtures.append(runtime, daily_env, "New evidence", at="2026-10-29T00:01:30-07:00")
    elif change == "timezone":
        runtime.settings.user_timezone = "UTC"
    else:
        await runtime.chat_repository.update_chat(
            daily_env.session["chat_id"], user_id=fixtures.USER,
            composer_preferences={"llm_id": "fixed-model" if change == "model" else "test-model",
                                  "incognito": change == "privacy"},
        )
    result = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=2),
    )
    assert result["status"] == "completed"
    assert len(attempts) == 2


async def test_repeated_summary_failures_increase_the_retry_delay(runtime, daily_env):
    await fixtures.append(runtime, daily_env)
    attempts = []

    async def summarize(request):
        attempts.append(request)
        if len(attempts) <= 2:
            raise RuntimeError("temporary provider failure")
        return DailySummary(markdown="Daily summary", recap="Preserved context")

    for minute in [0, 5]:
        with pytest.raises(RuntimeError):
            await daily_env.service(summarize=summarize).run_due(
                fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=minute),
            )
    deferred = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=10),
    )
    assert deferred["status"] == "deferred"
    assert len(attempts) == 2
    recovered = await daily_env.service(summarize=summarize).run_due(
        fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=15),
    )
    assert recovered["status"] == "completed"
    assert len(attempts) == 3


async def test_summary_cooldown_survives_runtime_reconstruction(runtime, daily_env, tmp_db, tmp_session_factory):
    from local_runtime.chat.sessions import SessionManager

    await fixtures.append(runtime, daily_env)

    async def unavailable(_request):
        raise RuntimeError("model unavailable")

    with pytest.raises(RuntimeError):
        await daily_env.service(summarize=unavailable).run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    restored = SessionManager(runtime.settings, tmp_db, session_factory=tmp_session_factory)

    async def forbidden_summary(_request):
        pytest.fail("Restart must not bypass the persisted summary cooldown")

    try:
        result = await ManagerDaily(restored.manager_thread, summarize=forbidden_summary).run_due(
            fixtures.USER, now=fixtures.MIDNIGHT + timedelta(minutes=1),
        )
        assert result["status"] == "deferred"
        assert result["reason"] == "summary_backoff"
        assert len(await restored.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    finally:
        await restored.close_all()
