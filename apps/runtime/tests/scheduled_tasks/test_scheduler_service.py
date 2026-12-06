"""SchedulerService + /api/scheduler router tests with a faked SessionManager."""

from __future__ import annotations

import asyncio
import shutil
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.scheduled_tasks import service as service_module
from local_runtime.scheduled_tasks.service import (
    AUTO_PAUSE_THRESHOLD,
    ScheduleValidationError,
)
from local_runtime.scheduled_tasks.summary import describe_schedule
from local_runtime.schemas.scheduler import ScheduledTaskRow

from tests.scheduled_tasks.fakes import (
    DEFAULT_PREFS,
    FakeSessionManager,
    _make_task,
)

# ── trigger validation ───────────────────────────────────────────────────


async def test_build_trigger_rejects_bad_schedules(scheduler_env):
    env = scheduler_env
    bad = [
        {"schedule_type": "interval", "interval_seconds": None},
        {"schedule_type": "cron", "cron_expression": "not a cron"},
        {"schedule_type": "one_time", "execute_at": "yesterday"},
    ]
    for overrides in bad:
        task = await _make_task(env, **overrides)
        with pytest.raises(ScheduleValidationError):
            env.service.build_trigger(task)


async def test_manual_task_has_no_trigger_but_still_runs_on_demand(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, schedule_type="manual", interval_seconds=None)
    env.service.register(task)
    assert env.service._scheduler.get_job(task.id) is None
    assert env.service.next_run_at(task.id) is None

    await env.service._execute(task.id, manual=True)
    runs = await env.store.list_runs(task.id)
    assert runs and runs[0].outcome == "success"


async def test_register_sets_trigger_and_next_run(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, schedule_type="cron", cron_expression="0 9 * * 1-5",
                            interval_seconds=None, timezone="Asia/Shanghai")
    env.service.register(task)
    assert env.service._scheduler.get_job(task.id) is not None
    env.service.unregister(task.id)
    assert env.service._scheduler.get_job(task.id) is None


# ── execution ────────────────────────────────────────────────────────────


async def test_execute_success_creates_chat_and_records_run(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    assert len(env.manager.chat_repository.created) == 1
    created = env.manager.chat_repository.created[0]
    assert created["workspace_id"] == env.workspace.id
    assert created["title"].startswith("[Scheduled] MR summary")
    assert env.manager.prompts_run[0][1] == "Summarize my MRs"

    runs = await env.store.list_runs(task.id)
    assert len(runs) == 1
    assert runs[0].outcome == "success"
    assert runs[0].chat_id == created["chat_id"]

    updated = await env.store.get(task.id)
    assert updated.execution_count == 1
    assert updated.last_chat_id == created["chat_id"]
    assert updated.consecutive_failures == 0


async def test_error_events_mark_run_failed_and_auto_pause(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [{"type": "error", "error": "boom"}]
    for _ in range(AUTO_PAUSE_THRESHOLD):
        await env.service._execute(task.id, manual=True)

    updated = await env.store.get(task.id)
    assert updated.status == "failed"
    assert updated.consecutive_failures == AUTO_PAUSE_THRESHOLD
    assert updated.last_error == "boom"
    runs = await env.store.list_runs(task.id)
    assert all(r.outcome == "error" for r in runs)


async def test_run_prompt_exception_is_recorded(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_error = RuntimeError("gateway exploded")
    await env.service._execute(task.id, manual=False)
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error" and "gateway exploded" in runs[0].error


async def test_overlap_records_skipped_run(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.service._in_flight.add(task.id)
    await env.service._execute(task.id, manual=False)
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "skipped_missed"
    assert (await env.store.get(task.id)).execution_count == 0


async def test_holding_runtime_skips_instead_of_failing(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.holding_new_turns = True
    await env.service._execute(task.id, manual=False)
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "skipped_missed"
    assert (await env.store.get(task.id)).consecutive_failures == 0


async def test_paused_task_does_not_execute(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, status="paused")
    await env.service._execute(task.id, manual=False)
    assert await env.store.list_runs(task.id) == []
    # ...but a manual run still works
    await env.service._execute(task.id, manual=True)
    assert len(await env.store.list_runs(task.id)) == 1


async def test_deleted_workspace_unregisters_trigger(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.service.register(task)
    # Remove the workspace out from under the live trigger. Depending on FK
    # enforcement the task row may cascade away too; either branch of
    # _execute must drop the registration without recording a run.
    from local_runtime.persistence.sql.models import WorkspaceModel

    async with env.store._session_factory() as session:
        ws = await session.get(WorkspaceModel, env.workspace.id)
        await session.delete(ws)
        await session.commit()

    await env.service._execute(task.id, manual=False)
    assert env.service._scheduler.get_job(task.id) is None
    assert len(env.manager.chat_repository.created) == 0


async def test_restore_on_boot_registers_active_and_records_missed(scheduler_env):
    env = scheduler_env
    active = await _make_task(env)
    paused = await _make_task(env, status="paused")
    long_missed = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
    missed = await _make_task(env)
    await env.store.update(missed.id, next_run_at=long_missed)

    await env.service.start()
    assert env.service._scheduler.get_job(active.id) is not None
    assert env.service._scheduler.get_job(paused.id) is None
    runs = await env.store.list_runs(missed.id)
    assert runs and runs[0].outcome == "skipped_missed"


async def test_run_chat_inherits_workspace_model(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    created = env.manager.chat_repository.created[0]
    assert created["composer_preferences"] == DEFAULT_PREFS


async def test_task_llm_override_beats_workspace_default(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, llm_id="llm_override")
    await env.service._execute(task.id, manual=False)
    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["llm_id"] == "llm_override"
    assert prefs["mode"] == DEFAULT_PREFS["mode"]  # mode still inherited


async def test_task_llm_override_works_without_prior_chats(scheduler_env):
    env = scheduler_env
    env.manager.chat_repository.existing_chats = []
    task = await _make_task(env, llm_id="llm_override")
    await env.service._execute(task.id, manual=False)
    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs == {"llm_id": "llm_override"}
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "success"


async def test_no_workspace_model_records_actionable_error(scheduler_env):
    env = scheduler_env
    env.manager.chat_repository.existing_chats = []  # fresh workspace, no model yet
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    assert env.manager.chat_repository.created == []
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error"
    assert "No model configured" in runs[0].error
    updated = await env.store.get(task.id)
    assert updated.consecutive_failures == 1
    fact = env.publisher.published[0]
    assert fact["outcome"] == "error" and fact["chat_id"] is None


async def test_a_missing_workspace_stops_the_schedule_instead_of_failing_it(
    scheduler_env, tmp_path
):
    """A workspace deleted from the desktop leaves the runtime row behind, so
    the trigger keeps firing against a folder that is gone.

    Retrying cannot bring a deleted folder back. The task is therefore parked
    on the first fire that finds it missing, rather than spending the whole
    failure budget -- five runs and five cards, 25 minutes on a five-minute
    task -- and then being recorded as though the task itself had failed.
    """
    env = scheduler_env
    task = await _make_task(env)
    (tmp_path / "sched-ws").rmdir()

    await env.service._execute(task.id, manual=False)

    reloaded = await env.store.get(task.id)
    assert reloaded.status == "paused"
    assert reloaded.next_run_at is None, "a parked task must not advertise a next run"
    assert env.service.next_run_at(task.id) is None, "the trigger is gone"
    assert reloaded.consecutive_failures == 0, "the workspace failed, not the task"

    assert env.manager.chat_repository.created == [], "no chat for an unusable workspace"
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "skipped_missed"
    assert "workspace folder is missing" in runs[0].error
    assert env.publisher.started == [], "a run that cannot start announces nothing"

    # One card explaining why it stopped, rather than five failure cards.
    assert len(env.publisher.cancelled) == 1
    fact = env.publisher.cancelled[0]
    assert fact["reason"] == "paused"
    assert "workspace folder is missing" in fact["error"]


async def test_a_parked_task_stops_consuming_fires(scheduler_env, tmp_path):
    env = scheduler_env
    task = await _make_task(env)
    (tmp_path / "sched-ws").rmdir()

    for _ in range(AUTO_PAUSE_THRESHOLD + 3):
        await env.service._execute(task.id, manual=False)

    # Only the first fire did anything; the rest found a paused task.
    assert len(await env.store.list_runs(task.id)) == 1
    assert len(env.publisher.cancelled) == 1


async def test_running_it_by_hand_reports_the_error_without_parking_it(
    scheduler_env, tmp_path
):
    # Someone asking for a run right now wants to see what is wrong, not to
    # have the task quietly parked underneath them.
    env = scheduler_env
    task = await _make_task(env)
    (tmp_path / "sched-ws").rmdir()

    await env.service._execute(task.id, manual=True)

    reloaded = await env.store.get(task.id)
    assert reloaded.status == "active"
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error"
    assert "workspace folder is missing" in runs[0].error


async def test_a_present_workspace_folder_is_usable(scheduler_env):
    assert await env_reason(scheduler_env) is None


async def env_reason(env):
    return await env.service.workspace_unavailable_reason(env.workspace.id)


async def test_unknown_workspace_is_reported_rather_than_crashing(scheduler_env):
    env = scheduler_env

    async def missing(_workspace_id):
        raise KeyError("gone")

    env.service.workspace_store.get = missing
    reason = await env_reason(env)
    assert reason and "no longer exists" in reason


async def test_run_log_and_input_required_flow(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [
        {"type": "status"},
        {"type": "approval_request", "request_id": "req_1"},
        {"type": "approval_request", "request_id": "req_2"},
        {"type": "done"},
    ]
    await env.service._execute(task.id, manual=False)

    # One input-required fact per run, regardless of repeated requests.
    assert len(env.publisher.input_required) == 1
    fact = env.publisher.input_required[0]
    assert fact["task"].id == task.id and fact["chat_id"]

    runs = await env.store.list_runs(task.id)
    kinds = [entry["kind"] for entry in (runs[0].detail or [])]
    assert kinds[0] == "started"
    assert "input_required" in kinds
    assert kinds[-1] == "finished"


async def test_run_log_records_error_entries(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [{"type": "error", "error": "boom"}]
    await env.service._execute(task.id, manual=True)
    runs = await env.store.list_runs(task.id)
    entries = runs[0].detail or []
    assert any(e["kind"] == "error" and "boom" in e["message"] for e in entries)
    assert entries[-1]["kind"] == "finished" and "failed" in entries[-1]["message"]


# ── a run stopped on a question ─────────────────────────────────


async def _run_with_log(env, task_id: str, kinds: list[str], *, finished: bool):
    run = await env.store.start_run(task_id, chat_id="chat_x")
    await env.store.update_run_detail(
        run.id, [{"at": "t", "kind": k, "message": k} for k in kinds]
    )
    if finished:
        await env.store.finish_run(run.id, outcome="success")
    return run


async def test_a_run_suspended_on_a_question_marks_its_task(scheduler_env):
    """Nothing on the task row records this: the task still reads Active
    while its run sits there waiting for an answer."""
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(env, task.id, ["started", "input_required"], finished=False)

    assert await env.store.tasks_awaiting_input() == {task.id}


async def test_a_run_that_answered_and_finished_is_no_longer_waiting(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(
        env, task.id, ["started", "input_required", "finished"], finished=True
    )

    assert await env.store.tasks_awaiting_input() == set()


async def test_a_question_that_was_answered_stops_the_task_waiting(scheduler_env):
    """The reported bug: the list kept saying "Needs you" after the answer,
    because the question's own entry stays in the history forever."""
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(
        env,
        task.id,
        ["started", "input_required", "input_resolved"],
        finished=False,
    )

    assert await env.store.tasks_awaiting_input() == set()


async def test_a_second_question_after_an_answer_waits_again(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(
        env,
        task.id,
        ["input_required", "input_resolved", "input_required"],
        finished=False,
    )

    assert await env.store.tasks_awaiting_input() == {task.id}


async def test_a_declined_question_stops_the_task_waiting(scheduler_env):
    """Nobody answered, the run declined it and carried on: still not
    something the user has to do anything about."""
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(
        env,
        task.id,
        ["input_required", "unattended_declined"],
        finished=False,
    )

    assert await env.store.tasks_awaiting_input() == set()


async def test_the_run_chat_is_reachable_while_the_run_is_still_going(scheduler_env):
    """last_chat_id used to be written only when a run finished, so the
    "open the run's chat" button did nothing for the one case that matters
    most: a run stopped waiting for an answer."""
    env = scheduler_env
    task = await _make_task(env)

    await env.store.start_run(task.id, chat_id="chat_live")

    stored = await env.store.get(task.id)
    assert stored.last_chat_id == "chat_live"

async def test_an_ordinary_in_flight_run_is_not_waiting(scheduler_env):
    # Still running, but nobody asked anything.
    env = scheduler_env
    task = await _make_task(env)
    await _run_with_log(env, task.id, ["started"], finished=False)

    assert await env.store.tasks_awaiting_input() == set()


async def test_the_task_list_reports_which_tasks_are_waiting(api):
    env = api.env
    waiting = await _make_task(env, title="needs an answer")
    ordinary = await _make_task(env, title="just running")
    await _run_with_log(env, waiting.id, ["started", "input_required"], finished=False)
    await _run_with_log(env, ordinary.id, ["started"], finished=False)

    body = (await api.client.get("/api/scheduler/tasks")).json()
    flags = {t["title"]: t["awaiting_input"] for t in body}

    assert flags["needs an answer"] is True
    assert flags["just running"] is False


async def test_fetching_one_task_reports_it_too(api):
    env = api.env
    task = await _make_task(env)
    await _run_with_log(env, task.id, ["started", "input_required"], finished=False)

    body = (await api.client.get(f"/api/scheduler/tasks/{task.id}")).json()
    assert body["awaiting_input"] is True


# ── deleting a task, and optionally its chats ────────────────────────


async def _task_with_runs(env, chat_ids: list[str | None]) -> Any:
    task = await _make_task(env)
    for chat_id in chat_ids:
        run = await env.store.start_run(task.id, chat_id=chat_id)
        await env.store.finish_run(run.id, outcome="success")
    return task


async def test_deleting_a_tasks_chats_sweeps_each_one_once(scheduler_env):
    """A nightly task can strand hundreds of chats. The sweep collects them
    from the run rows, which is why it has to happen before the task goes."""
    env = scheduler_env
    task = await _task_with_runs(env, ["chat_a", "chat_b", "chat_a", None])

    deleted = await env.service.delete_task_chats(task.id)

    assert deleted == 2, "each distinct chat once; a run without one is skipped"
    assert sorted(env.manager.chat_repository.archived) == ["chat_a", "chat_b"]
    assert sorted(env.manager.closed) == ["chat_a", "chat_b"], "sessions closed too"


async def test_a_chat_that_cannot_be_deleted_does_not_strand_the_rest(scheduler_env):
    # One already-gone chat must not leave the remaining ones behind.
    env = scheduler_env
    task = await _task_with_runs(env, ["chat_a", "chat_b", "chat_c"])
    env.manager.chat_repository.archive_failures = {"chat_b"}

    deleted = await env.service.delete_task_chats(task.id)

    assert deleted == 2
    assert sorted(env.manager.chat_repository.archived) == ["chat_a", "chat_c"]


async def test_deleting_a_task_keeps_its_chats_unless_asked(api):
    """Chats are a record of work that outlives the schedule, so the default
    stays non-destructive."""
    env = api.env
    task = await _task_with_runs(env, ["chat_a"])

    response = await api.client.delete(f"/api/scheduler/tasks/{task.id}")

    assert response.status_code == 204
    assert env.manager.chat_repository.archived == []
    assert await env.store.get(task.id) is None


async def test_delete_chats_flag_removes_them_with_the_task(api):
    env = api.env
    task = await _task_with_runs(env, ["chat_a", "chat_b"])

    response = await api.client.delete(
        f"/api/scheduler/tasks/{task.id}?delete_chats=true"
    )

    assert response.status_code == 204
    assert sorted(env.manager.chat_repository.archived) == ["chat_a", "chat_b"]
    assert await env.store.get(task.id) is None


# ── finishing a run is once-only ──────────────────────────────────


async def test_finishing_a_run_twice_does_not_double_count_or_downgrade(scheduler_env):
    """Reported on !506: a second finish_run incremented execution_count
    again and let a late success overwrite a recorded failure."""
    env = scheduler_env
    task = await _make_task(env)
    run = await env.store.start_run(task.id, chat_id="chat_x")
    await env.store.finish_run(run.id, outcome="error", error="boom")
    first = await env.store.get(task.id)

    again = await env.store.finish_run(run.id, outcome="success")

    assert again is not None
    stored, reloaded = again
    assert stored.outcome == "error", "a finished run keeps the outcome it recorded"
    assert stored.error == "boom"
    assert reloaded.execution_count == first.execution_count
    assert reloaded.consecutive_failures == first.consecutive_failures


async def test_finishing_a_run_as_running_is_refused(scheduler_env):
    # Such a row has finished_at set but is still selected by the
    # interrupted-run sweep, so nothing can ever reconcile it.
    env = scheduler_env
    task = await _make_task(env)
    run = await env.store.start_run(task.id, chat_id="chat_x")
    with pytest.raises(ValueError):
        await env.store.finish_run(run.id, outcome="running")


# ── why a run failed ─────────────────────────────────────────────────────


async def test_run_log_records_the_transport_retry_ladder(scheduler_env):
    """Without these the history shows only the final one-line exception, and
    "Connection error." cannot be told apart from a model that refused."""
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [
        {
            "type": "status",
            "status": "llm_retrying",
            "message": "Model temporarily unavailable - retrying 1/7...",
            "retry_attempt": 1,
            "max_retries": 7,
            "wait_seconds": 1.0,
        },
        {
            "type": "status",
            "status": "llm_retry_exhausted",
            "message": "Unable to reach the model after 8 attempts.",
            "retry_attempt": 7,
            "max_retries": 7,
        },
        {"type": "error", "error": "Connection error."},
    ]
    await env.service._execute(task.id, manual=True)

    entries = (await env.store.list_runs(task.id))[0].detail or []
    retries = [e for e in entries if e["kind"] == "retry"]
    assert len(retries) == 2
    assert retries[0]["attempt"] == 1 and retries[0]["max_retries"] == 7
    assert retries[0]["wait_seconds"] == 1.0
    assert retries[1]["exhausted"] is True


async def test_run_log_keeps_the_provider_status_and_body(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [
        {
            "type": "error",
            "error": "Connection error.",
            "status_code": 503,
            "error_body": '{"detail": "upstream unavailable"}',
        }
    ]
    await env.service._execute(task.id, manual=True)

    entries = (await env.store.list_runs(task.id))[0].detail or []
    failure = next(e for e in entries if e["kind"] == "error")
    assert failure["status_code"] == 503
    assert "upstream unavailable" in failure["error_body"]


async def test_run_log_names_the_exception_class(scheduler_env):
    # Provider SDKs collapse different faults into the same sentence, so the
    # class is the only thing that says which one it was.
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_error = ConnectionResetError("Connection error.")
    await env.service._execute(task.id, manual=True)

    entries = (await env.store.list_runs(task.id))[0].detail or []
    failure = next(e for e in entries if e["kind"] == "error")
    assert failure["reason"] == "ConnectionResetError"


# ── a host that slept mid-run ────────────────────────────────────────────


class StubSuspendWatcher:
    """Stands in for the real watcher so a test can say "the host slept"."""

    seconds = 0.0

    def __init__(self, **_: Any) -> None:
        self._seconds = type(self).seconds

    @property
    def suspended_seconds(self) -> float:
        return self._seconds

    @property
    def suspended(self) -> bool:
        return self._seconds > 0.0

    async def __aenter__(self) -> StubSuspendWatcher:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        return None


@pytest.fixture
def host_sleeps(monkeypatch):
    """Make runs in this test observe a host suspend of the given length."""

    def _apply(seconds: float) -> None:
        StubSuspendWatcher.seconds = seconds
        monkeypatch.setattr(service_module, "SuspendWatcher", StubSuspendWatcher)

    yield _apply
    StubSuspendWatcher.seconds = 0.0


async def test_a_run_the_host_slept_through_is_interrupted_not_failed(
    scheduler_env, host_sleeps
):
    """The provider error a suspend produces is a symptom: the request's
    socket died and the retries landed before the network came back."""
    env = scheduler_env
    task = await _make_task(env)
    host_sleeps(900.0)
    env.manager.prompt_error = ConnectionError("Connection error.")

    await env.service._execute(task.id, manual=False)

    run = (await env.store.list_runs(task.id))[0]
    assert run.outcome == "interrupted"
    assert "slept for 15m" in (run.error or "")
    # The original cause is not thrown away.
    assert "Connection error." in (run.error or "")


async def test_sleeping_through_a_run_never_auto_pauses_the_task(
    scheduler_env, host_sleeps
):
    """A laptop that sleeps nightly would otherwise auto-pause every
    schedule it interrupts."""
    env = scheduler_env
    task = await _make_task(env)
    host_sleeps(900.0)
    env.manager.prompt_error = ConnectionError("Connection error.")

    for _ in range(AUTO_PAUSE_THRESHOLD + 2):
        await env.service._execute(task.id, manual=False)

    reloaded = await env.store.get(task.id)
    assert reloaded.consecutive_failures == 0
    assert reloaded.status == "active"


async def test_an_interrupted_run_still_counts_as_having_run(
    scheduler_env, host_sleeps
):
    # It created a chat and did partial work, so "Open chat" must reach it.
    env = scheduler_env
    task = await _make_task(env)
    host_sleeps(900.0)
    env.manager.prompt_error = ConnectionError("Connection error.")

    await env.service._execute(task.id, manual=False)

    reloaded = await env.store.get(task.id)
    assert reloaded.execution_count == 1
    assert reloaded.last_chat_id == (await env.store.list_runs(task.id))[0].chat_id
    assert reloaded.last_error and "slept" in reloaded.last_error


async def test_a_suspend_that_broke_nothing_leaves_the_run_successful(
    scheduler_env, host_sleeps
):
    # Sleeping between turns is not a failure; only a failed run is reclassified.
    env = scheduler_env
    task = await _make_task(env)
    host_sleeps(900.0)

    await env.service._execute(task.id, manual=False)

    run = (await env.store.list_runs(task.id))[0]
    assert run.outcome == "success"
    assert run.error is None


async def test_run_completed_fact_published_with_delivery(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, delivery="silent")
    await env.service._execute(task.id, manual=False)
    assert len(env.publisher.published) == 1
    fact = env.publisher.published[0]
    assert fact["task"].workspace_id == env.workspace.id
    assert fact["task"].id == task.id
    assert fact["task"].delivery == "silent"
    assert fact["outcome"] == "success"
    assert fact["chat_id"] == env.manager.chat_repository.created[0]["chat_id"]
    # Detail the notification card renders.
    assert fact["duration_seconds"] is not None and fact["duration_seconds"] >= 0
    assert fact["started_at"]
    assert fact["auto_paused"] is False
    assert fact["workspace_label"] == "sched-ws"


async def test_run_started_fact_published_before_the_turn(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    assert len(env.publisher.started) == 1
    fact = env.publisher.started[0]
    assert fact["task"].id == task.id
    assert fact["chat_id"] == env.manager.chat_repository.created[0]["chat_id"]
    assert fact["run_id"]


async def test_no_run_started_fact_without_a_model(scheduler_env):
    env = scheduler_env
    # No model means no chat and no turn, so there is no run to announce.
    env.manager.chat_repository.existing_chats = []
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    assert env.publisher.started == []


async def test_no_fact_for_skipped_runs(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.holding_new_turns = True
    await env.service._execute(task.id, manual=False)
    assert env.publisher.published == []


async def test_auto_pause_fact_carries_failed_status(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    env.manager.prompt_events = [{"type": "error", "error": "boom"}]
    for _ in range(AUTO_PAUSE_THRESHOLD):
        await env.service._execute(task.id, manual=True)
    assert env.publisher.published[-1]["task_status"] == "failed"
    assert env.publisher.published[-1]["outcome"] == "error"
    # The auto-pause rides on the failing run's fact rather than a second
    # cancelled event, so the user is notified once.
    assert env.publisher.published[-1]["auto_paused"] is True
    assert [f["auto_paused"] for f in env.publisher.published[:-1]] == [False] * (
        AUTO_PAUSE_THRESHOLD - 1
    )


async def test_start_reconciles_interrupted_runs_without_burning_budget(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.store.start_run(task.id, chat_id="chat_dead")  # left 'running'
    before = await env.store.get(task.id)

    await env.service.start()

    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error"
    assert "restarted" in runs[0].error
    after = await env.store.get(task.id)
    assert after.consecutive_failures == before.consecutive_failures == 0
    assert after.execution_count == before.execution_count == 0
    assert await env.store.interrupted_runs() == []


# ── HTTP router contract ─────────────────────────────────────────────────
# The `api` fixture is in conftest.py, shared with the other modules here.


def _create_body(env, **overrides) -> dict[str, Any]:
    body = {
        "workspace_id": env.workspace.id,
        "title": "Morning summary",
        "prompt": "Summarize my open MRs",
        "schedule_type": "cron",
        "cron_expression": "0 9 * * 1-5",
        "timezone": "Asia/Shanghai",
        "delivery": "notify",
    }
    body.update(overrides)
    return body


async def test_a_rejected_patch_leaves_the_task_exactly_as_it_was(api):
    """422 has to mean "nothing happened".

    The schedule is parsed by `register`, which used to run after the write:
    the bogus cron was committed, the task stayed active advertising a
    next_run_at it would never honour, and the old job stayed registered
    against a schedule no longer in the row. `create_task` already deletes
    the row it could not register; these paths should match it.
    """
    client, env = api.client, api.env
    created = (await client.post("/api/scheduler/tasks", json=_create_body(env))).json()
    before = (await client.get(f"/api/scheduler/tasks/{created['id']}")).json()

    resp = await client.patch(
        f"/api/scheduler/tasks/{created['id']}",
        json={"cron_expression": "not a cron"},
    )

    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["code"] == "invalid_schedule"
    after = (await client.get(f"/api/scheduler/tasks/{created['id']}")).json()
    assert after == before, "the rejected schedule was persisted anyway"


async def test_a_task_whose_schedule_cannot_be_registered_is_not_resumed(api):
    """Resume used to flip the row to active before anything parsed the
    schedule, so a 422 left an Active task with no trigger: it shows as
    scheduled in the UI and never fires."""
    client, env = api.client, api.env
    created = (await client.post("/api/scheduler/tasks", json=_create_body(env))).json()
    await client.post(f"/api/scheduler/tasks/{created['id']}/pause")
    # Straight past the router, the way the PATCH bug above used to.
    await env.store.update(created["id"], cron_expression="not a cron")

    resp = await client.post(f"/api/scheduler/tasks/{created['id']}/resume")

    assert resp.status_code == 422, resp.text
    after = (await client.get(f"/api/scheduler/tasks/{created['id']}")).json()
    assert after["status"] == "paused", "an unschedulable task was left active"
    assert env.service._scheduler.get_job(created["id"]) is None


async def test_the_api_says_why_a_task_cannot_run(api):
    """Whether a task's workspace is usable is the runtime's answer to give.

    The desktop used to work this out from its own list of local projects --
    a different source of truth, and when the two disagreed the panel said a
    task's runs could not start while the runtime was starting them happily.
    """
    client, env = api.client, api.env
    created = (await client.post("/api/scheduler/tasks", json=_create_body(env))).json()
    assert created["workspace_unavailable_reason"] is None

    shutil.rmtree(env.workspace.workspace_root)

    listed = (await client.get("/api/scheduler/tasks")).json()
    assert listed[0]["workspace_unavailable_reason"], "the list gives no reason"
    fetched = (await client.get(f"/api/scheduler/tasks/{created['id']}")).json()
    assert env.workspace.workspace_root in fetched["workspace_unavailable_reason"], (
        "the reason should name the folder that is missing"
    )


async def test_router_crud_lifecycle(api):
    client, env = api.client, api.env

    resp = await client.post("/api/scheduler/tasks", json=_create_body(env))
    assert resp.status_code == 200, resp.text
    task = resp.json()
    assert task["id"].startswith("task_")
    assert task["status"] == "active"
    assert task["next_run_at"] is not None

    resp = await client.get("/api/scheduler/tasks", params={"workspace_id": env.workspace.id})
    assert [t["id"] for t in resp.json()] == [task["id"]]

    resp = await client.patch(
        f"/api/scheduler/tasks/{task['id']}",
        json={"title": "Renamed", "schedule_type": "interval", "interval_seconds": 7200},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["title"] == "Renamed"
    assert body["schedule_type"] == "interval"
    assert body["cron_expression"] is None

    resp = await client.post(f"/api/scheduler/tasks/{task['id']}/pause")
    body = resp.json()
    assert body["status"] == "paused"
    # A stale next_run_at renders as a confusing "Next <past time>".
    assert body["next_run_at"] is None
    assert env.service._scheduler.get_job(task["id"]) is None

    resp = await client.post(f"/api/scheduler/tasks/{task['id']}/resume")
    assert resp.json()["status"] == "active"
    assert env.service._scheduler.get_job(task["id"]) is not None

    resp = await client.get(f"/api/scheduler/tasks/{task['id']}/runs")
    assert resp.json() == []

    resp = await client.delete(f"/api/scheduler/tasks/{task['id']}")
    assert resp.status_code == 204
    assert (await client.get(f"/api/scheduler/tasks/{task['id']}")).status_code == 404


async def test_router_validation_errors(api):
    client, env = api.client, api.env

    resp = await client.post(
        "/api/scheduler/tasks", json=_create_body(env, workspace_id="ws_nope")
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "unknown_workspace"

    resp = await client.post(
        "/api/scheduler/tasks", json=_create_body(env, cron_expression="* * bogus")
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "invalid_schedule"
    # invalid create must not leave an orphan row behind
    assert await env.store.list(workspace_id=env.workspace.id) == []

    for verb, path in [
        ("get", "/api/scheduler/tasks/task_missing"),
        ("post", "/api/scheduler/tasks/task_missing/pause"),
        ("post", "/api/scheduler/tasks/task_missing/run"),
        ("delete", "/api/scheduler/tasks/task_missing"),
    ]:
        resp = await getattr(client, verb)(path)
        assert resp.status_code == 404, path


async def test_router_resume_resets_failure_budget(api):
    client, env = api.client, api.env
    resp = await client.post("/api/scheduler/tasks", json=_create_body(env))
    task_id = resp.json()["id"]
    env.manager.prompt_events = [{"type": "error", "error": "boom"}]
    for _ in range(AUTO_PAUSE_THRESHOLD):
        await env.service._execute(task_id, manual=True)
    assert (await env.store.get(task_id)).status == "failed"

    resp = await client.post(f"/api/scheduler/tasks/{task_id}/resume")
    body = resp.json()
    assert body["status"] == "active"
    assert body["consecutive_failures"] == 0
    assert body["last_error"] is None


async def test_router_run_now(api):
    client, env = api.client, api.env
    resp = await client.post("/api/scheduler/tasks", json=_create_body(env))
    task_id = resp.json()["id"]
    resp = await client.post(f"/api/scheduler/tasks/{task_id}/run")
    assert resp.status_code == 202
    # drain the fire-and-forget task
    import asyncio

    for _ in range(250):
        runs = await env.store.list_runs(task_id)
        if runs and runs[0].outcome != "running":
            break
        await asyncio.sleep(0.02)
    runs = await env.store.list_runs(task_id)
    assert runs and runs[0].outcome == "success"


# ── upcoming-run previews ────────────────────────────────────────────────────
# The form shows these before a task is saved, so they must come from the same
# trigger that will actually fire.


def _probe(**fields) -> ScheduledTaskRow:
    return ScheduledTaskRow(
        id="preview", workspace_id="ws", title="t", prompt="p", **fields
    )


async def test_cron_preview_lists_successive_fire_times(scheduler_env):
    times = scheduler_env.service.upcoming_runs(
        _probe(schedule_type="cron", cron_expression="0 9 * * *", timezone="UTC"),
        count=3,
    )
    assert len(times) == 3
    parsed = [datetime.fromisoformat(t) for t in times]
    assert [p.hour for p in parsed] == [9, 9, 9]
    assert parsed[0] < parsed[1] < parsed[2]
    assert (parsed[1] - parsed[0]).days == 1


async def test_interval_preview_steps_by_the_interval(scheduler_env):
    times = scheduler_env.service.upcoming_runs(
        _probe(schedule_type="interval", interval_seconds=3600), count=3
    )
    parsed = [datetime.fromisoformat(t) for t in times]
    assert (parsed[1] - parsed[0]).total_seconds() == 3600


async def test_a_one_time_task_previews_exactly_one_run(scheduler_env):
    times = scheduler_env.service.upcoming_runs(
        _probe(schedule_type="one_time", execute_at="2099-01-01T09:00:00+00:00"),
        count=5,
    )
    assert len(times) == 1


async def test_manual_tasks_have_nothing_to_preview(scheduler_env):
    assert scheduler_env.service.upcoming_runs(_probe(schedule_type="manual")) == []


async def test_an_invalid_schedule_is_rejected_not_silently_empty(scheduler_env):
    with pytest.raises(ScheduleValidationError):
        scheduler_env.service.upcoming_runs(
            _probe(schedule_type="cron", cron_expression="not a cron")
        )


# ── crontab day-of-week numbering ────────────────────────────────────────────
# crontab counts 0=Sunday; APScheduler's day_of_week counts 0=Monday. Getting
# this wrong fires every weekday schedule a day late.

#: A Monday, 00:00 UTC. These assertions name the exact weekdays a schedule
#: lands on, so they have to start from a known day: run from "now" they pass
#: or fail depending on whether 09:00 has gone by, which is how they were
#: failing every afternoon.
MONDAY_UTC = datetime(2026, 8, 31, tzinfo=UTC)


@pytest.mark.parametrize(
    ("expression", "expected_days"),
    [
        ("0 9 * * 1-5", ["Mon", "Tue", "Wed", "Thu", "Fri"]),
        ("0 9 * * 1", ["Mon"] * 3),
        ("0 9 * * 0", ["Sun"] * 3),
        ("0 9 * * 7", ["Sun"] * 3),  # crontab accepts 7 for Sunday too
        ("0 9 * * 6", ["Sat"] * 3),
        ("0 9 * * 1,3", ["Mon", "Wed", "Mon"]),
    ],
)
async def test_cron_weekdays_match_crontab_numbering(
    scheduler_env, expression, expected_days
):
    assert MONDAY_UTC.strftime("%a") == "Mon", "the reference date must be a Monday"
    times = scheduler_env.service.upcoming_runs(
        _probe(schedule_type="cron", cron_expression=expression, timezone="UTC"),
        count=len(expected_days),
        after=MONDAY_UTC,
    )
    days = [datetime.fromisoformat(t).strftime("%a") for t in times]
    assert days == expected_days


async def test_named_and_wildcard_day_fields_still_work(scheduler_env):
    for expression in ("0 9 * * mon-fri", "0 9 * * *", "0 9 * * */2"):
        times = scheduler_env.service.upcoming_runs(
            _probe(schedule_type="cron", cron_expression=expression, timezone="UTC"),
            count=2,
        )
        assert len(times) == 2, expression


# ── per-task permission mode ─────────────────────────────────────────────────
# "edit" makes writes and commands wait for an approval nobody is present to
# give, so a scheduled run hangs. Pinning a mode is what lets it finish.


async def test_permission_mode_is_pinned_onto_the_run_chat(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, permission_mode="plan")
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == "plan"
    # The model still comes from the workspace, untouched.
    assert prefs["llm_id"] == DEFAULT_PREFS["llm_id"]


async def test_without_a_mode_the_workspace_default_is_inherited(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == DEFAULT_PREFS["mode"]


async def test_mode_and_model_can_both_be_pinned(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, permission_mode="dangerous-edit", llm_id="llm_pinned")
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == "dangerous-edit"
    assert prefs["llm_id"] == "llm_pinned"


async def test_auto_mode_travels_as_the_pair_the_composer_sends(scheduler_env):
    """Auto is not a fourth mode: on the wire it is "edit" plus auto_mode, and
    it is the only posture that both acts and finishes with nobody watching."""
    env = scheduler_env
    task = await _make_task(env, auto_mode=True)
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == "edit"
    assert prefs["auto_mode"] is True


async def test_auto_mode_wins_over_a_stored_mode_rather_than_mixing(scheduler_env):
    """A row carrying both must not produce a posture the composer has no name
    for — auto is applied last and pins "edit" with it."""
    env = scheduler_env
    task = await _make_task(env, permission_mode="plan", auto_mode=True)
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == "edit"
    assert prefs["auto_mode"] is True


async def test_a_pinned_posture_sends_both_halves_of_the_pair(scheduler_env):
    """Pinning a mode pins auto_mode with it, even when it is False.

    Sending only half the pair let the other half be inherited, which is how
    a task saved as "Ask me" could run in Auto — see the test below.
    """
    env = scheduler_env
    task = await _make_task(env, permission_mode="plan")
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["mode"] == "plan"
    assert prefs["auto_mode"] is False


async def test_a_task_that_asks_for_approvals_cannot_inherit_auto_mode(scheduler_env):
    """The posture saved on the task wins over the workspace's last chat.

    Found by running a real scheduled task: it was stored as "edit" with
    auto_mode False and executed with auto_mode True, because the merge only
    wrote the key when it was True. The workspace's most recent chat had Auto
    on — the create form's default — so the run approved its own file write
    and finished, having been told to ask a person about every one.

    This is the worse direction of the surprise the scheduler exists to
    prevent: the user asked to be consulted, and was not.
    """
    env = scheduler_env
    env.manager.chat_repository.existing_chats = [
        SimpleNamespace(
            chat_id="chat_prior",
            metadata={
                "composer_preferences": {
                    **DEFAULT_PREFS,
                    "mode": "edit",
                    "auto_mode": True,
                }
            },
        )
    ]
    task = await _make_task(env, permission_mode="edit", auto_mode=False)
    await env.service._execute(task.id, manual=False)

    prefs = env.manager.chat_repository.created[0]["composer_preferences"]
    assert prefs["auto_mode"] is False, "a task saved as 'ask me' ran itself in Auto"


async def test_a_mode_alone_cannot_stand_in_for_a_missing_model(scheduler_env):
    """Pinning only a mode must not look like usable preferences — the agent
    cannot be built without a model."""
    env = scheduler_env
    env.manager.chat_repository.existing_chats = []  # workspace has no model
    task = await _make_task(env, permission_mode="plan")
    await env.service._execute(task.id, manual=False)

    assert env.manager.chat_repository.created == []
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error"
    assert "No model configured" in runs[0].error


# ── live streaming ───────────────────────────────────────────────────────────
# A scheduled run drives run_prompt inside the runtime, so unless the service
# forwards each event to the chat room the desktop shows an empty chat for the
# whole run. The interactive path gets this from main.handle_prompt.


class FakeChatStream:
    def __init__(self) -> None:
        self.began: list[dict[str, Any]] = []
        self.events: list[tuple[str, str, dict[str, Any]]] = []
        self.ended: list[str] = []

    async def begin(self, chat_id, *, submission_id, submission_payload_hash):
        self.began.append(
            {
                "chat_id": chat_id,
                "submission_id": submission_id,
                "hash": submission_payload_hash,
            }
        )

    async def emit(self, chat_id, event_type, payload):
        self.events.append((chat_id, event_type, payload))

    async def end(self, chat_id):
        self.ended.append(chat_id)


async def test_every_turn_event_is_forwarded_to_the_chat_room(scheduler_env):
    env = scheduler_env
    stream = FakeChatStream()
    env.service._chat_stream = stream
    task = await _make_task(env)
    env.manager.prompt_events = [
        {"type": "status"},
        {"type": "text_delta", "text": "hi"},
        {"type": "done"},
    ]
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    assert [e[1] for e in stream.events] == ["status", "text_delta", "done"]
    assert {e[0] for e in stream.events} == {chat_id}
    # The session opens before the first event and closes after the last.
    assert stream.began and stream.began[0]["chat_id"] == chat_id
    assert stream.ended == [chat_id]


async def test_the_stream_session_carries_the_run_submission(scheduler_env):
    """stream_id/seq stamping and the mid-run catch-up snapshot both hang off
    the session, so it has to name the same submission the turn uses."""
    env = scheduler_env
    stream = FakeChatStream()
    env.service._chat_stream = stream
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    runs = await env.store.list_runs(task.id)
    assert stream.began[0]["submission_id"] == f"sched_{runs[0].id}"
    assert stream.began[0]["hash"]


async def test_a_run_tells_the_turn_which_task_it_runs(scheduler_env):
    """The model reads the task's instructions as a message; the run passes
    the task with them, so the model learns they are a scheduled task's."""
    env = scheduler_env
    task = await _make_task(env, title="Morning MR summary", cron_expression="30 9 * * 1-5")

    await env.service._execute(task.id, manual=False)

    assert env.manager.last_prompt_kwargs["scheduled_task"] == {
        "id": task.id,
        "title": "Morning MR summary",
        "schedule": describe_schedule(task),
    }


async def test_a_failing_turn_still_closes_the_stream(scheduler_env):
    """A client left waiting on a stream that never terminates would spin
    forever, so the session closes however the turn ends."""
    env = scheduler_env
    stream = FakeChatStream()
    env.service._chat_stream = stream
    task = await _make_task(env)
    env.manager.prompt_events = [{"type": "error", "error": "boom"}]
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    assert stream.ended == [chat_id]


async def test_streaming_failures_never_fail_the_run(scheduler_env):
    class BrokenStream(FakeChatStream):
        async def emit(self, chat_id, event_type, payload):
            raise RuntimeError("socket gone")

    env = scheduler_env
    env.service._chat_stream = BrokenStream()
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "success", "a dropped frame must not fail the run"


async def test_runs_work_without_a_chat_stream(scheduler_env):
    # The port is optional; tests and headless runtimes have no socket server.
    env = scheduler_env
    env.service._chat_stream = None
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "success"


# ── deleted chats ────────────────────────────────────────────────────────────
# chat_id columns are plain strings with no FK (and SQLite runs with
# foreign_keys OFF), so nothing clears them when a chat is deleted.


async def test_deleting_a_chat_clears_the_task_and_run_pointers(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    chat_id = env.manager.chat_repository.created[0]["chat_id"]

    before = await env.store.get(task.id)
    assert before.last_chat_id == chat_id, "precondition: the task points at the chat"

    cleared = await env.store.forget_chat(chat_id)
    assert cleared == 2, "one task pointer and one run pointer"

    after = await env.store.get(task.id)
    assert after.last_chat_id is None, "no dead Open chat link"
    runs = await env.store.list_runs(task.id)
    assert runs[0].chat_id is None
    # The run itself is untouched: it still happened.
    assert runs[0].outcome == "success"


async def test_forgetting_an_unrelated_chat_changes_nothing(scheduler_env):
    env = scheduler_env
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)
    chat_id = env.manager.chat_repository.created[0]["chat_id"]

    assert await env.store.forget_chat("chat_someone_elses") == 0
    assert (await env.store.get(task.id)).last_chat_id == chat_id


# ── open cases: suspended runs, missed fires, skip noise ─────────────────


async def _hold_on_question(env, released: asyncio.Event, asked: asyncio.Event):
    """Make the next run stop on a question and stay there until released --
    what an unanswered ask_user_question actually does to a scheduled run."""

    async def run_prompt(chat_id: str, *, prompt: str | None = None, **kwargs: Any):
        yield {"type": "approval_request"}
        asked.set()
        await released.wait()
        yield {"type": "done"}

    env.manager.run_prompt = run_prompt


async def test_a_run_waiting_for_input_frees_its_concurrency_slot(scheduler_env):
    """Two unanswered questions must not stop every task on the machine.

    The slot is held for the *work*, not for the wait: a run parked on a
    question is consuming nothing, so it has no business blocking the queue.
    """
    env = scheduler_env
    env.service._semaphore = asyncio.Semaphore(1)  # any block shows up immediately

    released, asked = asyncio.Event(), asyncio.Event()
    await _hold_on_question(env, released, asked)
    waiting_task = await _make_task(env, title="waits on a question")
    parked = asyncio.create_task(env.service._execute(waiting_task.id, manual=False))
    await asyncio.wait_for(asked.wait(), timeout=5)

    # A second, unrelated task must still get through while the first waits.
    env.manager.run_prompt = FakeSessionManager.run_prompt.__get__(env.manager)
    other = await _make_task(env, title="unblocked")
    await asyncio.wait_for(env.service._execute(other.id, manual=False), timeout=5)

    assert [r.outcome for r in await env.store.list_runs(other.id)] == ["success"]

    released.set()
    await asyncio.wait_for(parked, timeout=5)


async def test_consecutive_skips_coalesce_into_one_counted_row(scheduler_env):
    """A 5-minute task left waiting overnight writes ~140 identical rows and
    buries the history it is supposed to explain."""
    env = scheduler_env
    task = await _make_task(env)
    env.manager.holding_new_turns = True  # every fire skips, same reason

    for _ in range(3):
        await env.service._execute(task.id, manual=False)

    runs = await env.store.list_runs(task.id)
    assert len(runs) == 1, f"expected one coalesced row, got {len(runs)}"
    assert runs[0].outcome == "skipped_missed"
    assert "3" in (runs[0].error or ""), f"count not surfaced: {runs[0].error!r}"


async def test_a_run_left_waiting_is_reminded(scheduler_env, monkeypatch):
    """One notification, then silence -- miss it and the only signal is a
    badge you have to go looking for."""
    env = scheduler_env
    monkeypatch.setattr(service_module, "INPUT_REMINDER_SECONDS", 0.05)

    released, asked = asyncio.Event(), asyncio.Event()
    await _hold_on_question(env, released, asked)
    task = await _make_task(env)
    parked = asyncio.create_task(env.service._execute(task.id, manual=False))
    await asyncio.wait_for(asked.wait(), timeout=5)
    await asyncio.sleep(0.25)  # long enough for at least one reminder

    assert len(env.publisher.input_required) >= 2, (
        f"no reminder was sent: {env.publisher.input_required}"
    )

    released.set()
    await asyncio.wait_for(parked, timeout=5)


async def test_an_answer_is_noticed_without_waiting_for_the_next_reminder(
    scheduler_env, monkeypatch
):
    """Answering is the common case, and it must show immediately.

    Reminders go out every half hour. If the answer were only noticed on that
    same cadence, a task would go on reading "Needs you" for up to thirty
    minutes after someone had dealt with it -- indistinguishable, to the
    person looking at the list, from not having fixed it at all.
    """
    env = scheduler_env
    # A reminder interval that cannot elapse during the test: if the run only
    # notices the answer when a reminder is due, this hangs rather than passing.
    monkeypatch.setattr(service_module, "INPUT_REMINDER_SECONDS", 30.0)
    monkeypatch.setattr(service_module, "RESOLUTION_POLL_SECONDS", 0.02)
    answered = asyncio.Event()
    monkeypatch.setattr(
        service_module, "is_approval_pending", lambda rid: not answered.is_set()
    )

    async def run_prompt(chat_id: str, *, prompt: str | None = None, **kwargs: Any):
        yield {"type": "approval_request", "request_id": "req-7"}
        await asyncio.sleep(0.1)  # the reminder loop sees it waiting
        answered.set()  # someone answers, and the turn resumes
        await asyncio.sleep(0.2)  # the run carries on working
        yield {"type": "done"}

    env.manager.run_prompt = run_prompt
    task = await _make_task(env)
    await asyncio.wait_for(env.service._execute(task.id, manual=False), timeout=10)

    run = (await env.store.list_runs(task.id))[0]
    kinds = [e.get("kind") for e in (run.detail or [])]
    assert "input_resolved" in kinds, f"the answer was never recorded: {run.detail}"
    assert kinds.count("input_required") == 1, f"asked more than once: {kinds}"


# ── cheap wins: catch-up policy and deterministic jitter ─────────────────


#: Outcomes a catch-up run can still leave behind once it is over. Not
#: ``skipped_missed``, which is written before the run even starts, and not
#: ``running``, which is the thing being waited for.
_FINISHED_OUTCOMES = {"success", "error", "cancelled"}


async def _wait_for_runs(env, task_id: str, timeout: float = 10.0) -> list[Any]:
    """run_now fires in the background; poll until a real run has *finished*.

    Two things make a naive wait wrong. The skip row is written first and
    synchronously, so waiting for "any row" returns before the catch-up has
    begun. And a row that merely exists is not a run that is over: ``running``
    is a row, so a caller asserting on the outcome would race the very turn it
    is waiting for -- which it loses under the load of the full suite.
    """
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        runs = await env.store.list_runs(task_id)
        if any(r.outcome in _FINISHED_OUTCOMES for r in runs):
            return runs
        # Gently: polling the same SQLite store the run is using starves it.
        await asyncio.sleep(0.2)
    return await env.store.list_runs(task_id)


async def test_a_recently_missed_recurring_task_runs_once_on_wake(scheduler_env):
    """Recording the miss is not the same as doing the work.

    A daily briefing the laptop slept through should still arrive once when
    the machine wakes, not silently wait for tomorrow.
    """
    env = scheduler_env
    missed_at = datetime.now(UTC) - timedelta(hours=6)
    task = await _make_task(env, next_run_at=missed_at.isoformat())

    await env.service._reconcile_missed(task, datetime.now(UTC))

    runs = await _wait_for_runs(env, task.id)
    assert any(r.outcome == "success" for r in runs), (
        f"no catch-up run happened: {[(r.outcome, r.error) for r in runs]}"
    )


async def test_a_long_missed_task_is_recorded_but_not_run(scheduler_env):
    """A task missed for a month should not suddenly execute: whatever it was
    going to report is long stale."""
    env = scheduler_env
    missed_at = datetime.now(UTC) - timedelta(days=30)
    task = await _make_task(env, next_run_at=missed_at.isoformat())

    await env.service._reconcile_missed(task, datetime.now(UTC))
    await asyncio.sleep(0.2)

    runs = await env.store.list_runs(task.id)
    assert [r.outcome for r in runs] == ["skipped_missed"]
    assert env.manager.prompts_run == [], "a stale task was executed anyway"


async def test_a_fire_missed_inside_the_grace_window_is_caught_up_at_boot(scheduler_env):
    """A restart shortly after a fire must not swallow it.

    Nothing makes this fire up for us. Jobs register with
    ``misfire_grace_time=None``, so APScheduler never *drops* a fire for a job
    it already holds -- but at boot ``register()`` builds a fresh trigger,
    whose next fire is computed from now. The fire that was due five minutes
    before the restart is simply not in it. The boot sweep is the only thing
    that can notice.
    """
    env = scheduler_env
    missed_at = datetime.now(UTC) - timedelta(minutes=5)
    task = await _make_task(env, next_run_at=missed_at.isoformat())

    await env.service.start()

    runs = await _wait_for_runs(env, task.id)
    outcomes = [r.outcome for r in runs]
    assert "skipped_missed" in outcomes, f"the miss was not recorded: {outcomes}"
    assert any(r.outcome == "success" for r in runs), (
        f"no catch-up run happened: {[(r.outcome, r.error) for r in runs]}"
    )


async def test_one_unexpected_error_does_not_abort_the_whole_boot_sweep(scheduler_env):
    """start() is awaited bare by the runtime's lifespan, so anything that
    escapes it stops the runtime from starting at all -- a machine with one bad
    task row would have no Cairnly, rather than Cairnly without that schedule."""
    env = scheduler_env
    broken = await _make_task(env)
    healthy = await _make_task(env)
    # A naive timestamp: datetime.fromisoformat parses it, and subtracting it
    # from an aware `now` raises TypeError inside the sweep.
    await env.store.update(broken.id, next_run_at="2020-01-01T00:00:00")

    await env.service.start()

    assert env.service._scheduler.get_job(healthy.id) is not None, (
        "a task after the broken one never got registered"
    )


async def test_a_long_missed_one_time_task_is_completed_not_run(scheduler_env):
    """A one-off has no later fire to wait for.

    The staleness bound used to be unreachable for one_time: the branch above
    it ran the task and returned, so a one-off scheduled for a Friday ran in
    full when the app was next opened two months later.
    """
    env = scheduler_env
    missed_at = datetime.now(UTC) - timedelta(days=30)
    task = await _make_task(
        env, schedule_type="one_time", execute_at=missed_at.isoformat(),
        interval_seconds=None, next_run_at=missed_at.isoformat(),
    )

    await env.service._reconcile_missed(task, datetime.now(UTC))
    await asyncio.sleep(0.2)

    runs = await env.store.list_runs(task.id)
    assert [r.outcome for r in runs] == ["skipped_missed"]
    assert env.manager.prompts_run == [], "a month-old one-off executed anyway"
    after = await env.store.get(task.id)
    assert after.status == "completed", (
        "left active, it reads 'Due now' against a moment long past and is "
        "re-examined on every boot for ever"
    )
    assert after.next_run_at is None


async def test_the_stored_next_run_is_when_the_run_actually_starts(scheduler_env):
    """`_fire` sleeps the spread offset before executing, so reporting the
    trigger's own time left rows claiming a moment they would not honour --
    and the list rendering "Due now" for minutes after every fire."""
    env = scheduler_env
    task = await _make_task(
        env, schedule_type="cron", cron_expression="0 9 * * *", interval_seconds=None
    )
    env.service.register(task)

    assert task.id in env.service._fire_offsets, "register must record the offset"
    # Pinned rather than asserted on: the offset is a hash of the task id, so
    # a generated id lands on zero about once in three hundred runs and the
    # assertion would pass while testing nothing.
    env.service._fire_offsets[task.id] = 240.0
    job = env.service._scheduler.get_job(task.id)

    reported = datetime.fromisoformat(env.service.next_run_at(task.id))

    assert reported == job.next_run_time + timedelta(seconds=240)


def test_jitter_is_deterministic_bounded_and_survives_restart(scheduler_env):
    """Claude Desktop derives the offset from the task so the same task always
    lands at the same minute. Python's hash() is salted per process, so a
    naive implementation would move every restart."""
    env = scheduler_env
    a = env.service._fire_delay("task_abc", 3600)
    b = env.service._fire_delay("task_abc", 3600)
    assert a == b, "offset is not stable within a process"

    # Distinct tasks should not all pile onto the same second.
    spread = {env.service._fire_delay(f"task_{i}", 3600) for i in range(12)}
    assert len(spread) > 6, f"offsets barely differ: {sorted(spread)}"

    assert all(0 <= env.service._fire_delay(f"t{i}", 3600) <= 300 for i in range(50))
    # Never delay a short-interval task past its own cadence.
    assert all(env.service._fire_delay(f"t{i}", 120) <= 60 for i in range(50))


async def test_an_unanswered_scheduled_run_is_eventually_declined(
    scheduler_env, monkeypatch
):
    """No permission mode is truly unattended: ask_user_question is a builtin
    on every workspace and any MCP server can raise an elicitation, so a task
    that ran alone all week can stall on the morning the model got unsure.

    Waiting forever is the wrong default for a run nobody is watching -- after
    a bounded wait the question is declined so the run finishes with what it
    has, and the log says so.
    """
    env = scheduler_env
    monkeypatch.setattr(service_module, "INPUT_REMINDER_SECONDS", 0.05)
    monkeypatch.setattr(service_module, "UNATTENDED_TIMEOUT_SECONDS", 0.15)
    declined: list[str] = []
    monkeypatch.setattr(
        service_module,
        "resolve_approval",
        lambda rid, response: (declined.append(rid), True)[1],
    )

    released = asyncio.Event()

    async def run_prompt(chat_id: str, *, prompt: str | None = None, **kwargs: Any):
        yield {"type": "approval_request", "request_id": "req-42"}
        try:
            await asyncio.wait_for(released.wait(), timeout=3)
        except TimeoutError:
            pass
        yield {"type": "done"}

    env.manager.run_prompt = run_prompt
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    assert declined == ["req-42"], f"the question was never declined: {declined}"
    run = (await env.store.list_runs(task.id))[0]
    kinds = {e.get("kind") for e in (run.detail or [])}
    assert "unattended_declined" in kinds, f"nothing recorded in the log: {run.detail}"


async def test_an_unanswered_elicitation_is_declined_through_its_own_resolver(
    scheduler_env, monkeypatch
):
    """ask_user_question is answered through the elicitation handler, not the
    approval resolver, and its event carries a different id."""
    env = scheduler_env
    monkeypatch.setattr(service_module, "INPUT_REMINDER_SECONDS", 0.05)
    monkeypatch.setattr(service_module, "UNATTENDED_TIMEOUT_SECONDS", 0.15)
    declined: list[tuple[str, str]] = []

    class _Handler:
        def resolve(self, eid, response):
            declined.append((eid, response.action))
            return True

    monkeypatch.setattr(service_module, "find_elicitation_handler", lambda eid: _Handler())
    released = asyncio.Event()

    async def run_prompt(chat_id: str, *, prompt: str | None = None, **kwargs: Any):
        yield {"type": "elicitation_request", "elicitation_id": "elicit-7"}
        try:
            await asyncio.wait_for(released.wait(), timeout=3)
        except TimeoutError:
            pass
        yield {"type": "done"}

    env.manager.run_prompt = run_prompt
    task = await _make_task(env)
    await env.service._execute(task.id, manual=False)

    assert declined == [("elicit-7", "decline")], f"not declined: {declined}"



# ── a run lasts until its chat is idle ───────────────────────────────────


class _Watches:
    """The chat's task listener: which background tasks each chat watches."""

    def __init__(self) -> None:
        self.by_chat: dict[str, list[dict[str, Any]]] = {}
        self.forgotten: list[str] = []

    def list_active(self, chat_id: str) -> list[dict[str, Any]]:
        return list(self.by_chat.get(chat_id, []))

    def forget_chat(self, chat_id: str) -> None:
        self.by_chat.pop(chat_id, None)
        self.forgotten.append(chat_id)


class _Steering:
    """The chat's steering queue: updates waiting for a turn to deliver them."""

    def __init__(self) -> None:
        self.by_chat: dict[str, list[Any]] = {}

    async def rows(self, chat_id: str) -> list[Any]:
        return list(self.by_chat.get(chat_id, []))


def _task_update(task_id: str = "bg_1") -> Any:
    return SimpleNamespace(
        payload={"steering_source": "system", "runtime_event": {"tasks": [{"task_id": task_id}]}}
    )


async def _until(condition, timeout: float = 5.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not condition():
        assert asyncio.get_running_loop().time() < deadline, "condition never held"
        await asyncio.sleep(0.01)


@pytest.fixture
def chat_with_wakeups(scheduler_env, monkeypatch):
    """A run whose first turn starts a build and ends watching it; later turns
    deliver what is waiting in the steering queue."""
    env = scheduler_env
    watches, steering = _Watches(), _Steering()
    env.manager.task_listener = watches
    env.manager.steering_queue = steering
    turns: list[dict[str, Any]] = []
    first_turn_events = [{"type": "done"}]

    async def run_prompt(chat_id, *, prompt, **kwargs):
        turns.append({"chat_id": chat_id, "prompt": prompt, **kwargs})
        if len(turns) == 1:
            watches.by_chat[chat_id] = [{"task_id": "bg_1"}]
            for event in first_turn_events:
                yield event
            return
        steering.by_chat.pop(chat_id, None)  # the turn took the update
        yield {"type": "done"}

    monkeypatch.setattr(env.manager, "run_prompt", run_prompt)
    return SimpleNamespace(
        env=env, watches=watches, steering=steering, turns=turns, first_turn_events=first_turn_events
    )


async def test_a_run_lasts_until_the_work_its_turn_left_running_reports(chat_with_wakeups):
    """A turn that ends watching a build is not the run's end: the run stays
    open (the next fire is skipped), and the build's update is the run's next
    turn. The run then finishes once, with one result."""
    rig = chat_with_wakeups
    env = rig.env
    task = await _make_task(env)

    run = asyncio.create_task(env.service._execute(task.id, manual=False))
    await _until(lambda: len(rig.turns) == 1 and rig.turns[0]["chat_id"] in env.service._wakes)
    chat_id = rig.turns[0]["chat_id"]

    assert env.service.is_running_in(chat_id)
    assert (await env.store.list_runs(task.id))[0].outcome == "running"
    assert env.publisher.published == []
    await env.service._execute(task.id, manual=False)  # the next fire, mid-wait
    assert "previous run was still in progress" in (await env.store.list_runs(task.id))[0].error

    rig.watches.by_chat.pop(chat_id)
    rig.steering.by_chat[chat_id] = [_task_update()]
    env.service.wake(chat_id)
    await asyncio.wait_for(run, 5)

    assert len(rig.turns) == 2
    assert rig.turns[1]["runtime_event"]["kind"] == "steering_wakeup"
    assert rig.turns[1]["runtime_event"]["tasks"] == [{"task_id": "bg_1"}]
    assert not env.service.is_running_in(chat_id)
    finished = [r for r in await env.store.list_runs(task.id) if r.chat_id == chat_id]
    assert [r.outcome for r in finished] == ["success"]
    assert [p["outcome"] for p in env.publisher.published] == ["success"]


async def test_a_run_waiting_past_its_limit_stops_watching_and_fails(chat_with_wakeups):
    rig = chat_with_wakeups
    env = rig.env
    env.service._max_run_seconds = 0.05
    task = await _make_task(env)

    await asyncio.wait_for(env.service._execute(task.id, manual=False), 5)

    chat_id = rig.turns[0]["chat_id"]
    assert rig.watches.forgotten == [chat_id], "a later update would start a turn nobody accounts for"
    assert len(rig.turns) == 1
    (published,) = env.publisher.published
    assert published["outcome"] == "error"
    assert published["error"].startswith("Timed out")


@pytest.mark.parametrize(
    ("last_event", "outcome"),
    [
        ({"type": "error", "error": "model refused"}, "error"),
        ({"type": "done", "finish_reason": "user_stopped"}, "cancelled"),
    ],
)
async def test_a_failed_or_stopped_turn_ends_the_run_without_waiting(chat_with_wakeups, last_event, outcome):
    rig = chat_with_wakeups
    rig.first_turn_events[:] = [last_event]
    task = await _make_task(rig.env)

    await asyncio.wait_for(rig.env.service._execute(task.id, manual=False), 5)

    assert len(rig.turns) == 1
    assert [p["outcome"] for p in rig.env.publisher.published] == [outcome]
