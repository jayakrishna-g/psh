"""Manager task management shares Runtime scheduling and owner admission."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from local_runtime.manager.context import observation_only
from local_runtime.manager.scheduling import ManagerSchedules
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.scheduled_tasks.service import SchedulerService
from local_runtime.schemas.scheduler import ScheduledTaskCreate, ScheduledTaskUpdate
from tests.manager import test_manager_service as fixtures

runtime = fixtures.runtime
USER = "test-user"


@pytest.fixture
async def schedules(runtime, tmp_session_factory, tmp_path):
    await fixtures.enable(runtime)
    session = await runtime.manager_thread.ensure_session(USER, llm_id="test-model")
    root = tmp_path / "project"
    root.mkdir()
    workspace = await runtime.workspace_store.upsert(str(root))
    await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id=USER)
    scheduler = SchedulerService(
        store=SchedulerTaskStore(tmp_session_factory), session_manager=runtime, settings=runtime.settings,
    )
    scheduler._scheduler.start(paused=True)
    manager = ManagerSchedules(runtime.manager_thread, scheduler)
    yield SimpleNamespace(api=manager, scheduler=scheduler, workspace=workspace, session=session)
    await scheduler.stop()


def body(env, **fields):
    return ScheduledTaskCreate(
        workspace_id=env.workspace.id, title="Daily worker report", prompt="Review the latest changes",
        schedule_type="cron", cron_expression="0 9 * * 1-5", timezone="America/Los_Angeles", **fields,
    )


async def test_manager_crud_uses_runtime_rows_and_triggers(schedules):
    api, scheduler = schedules.api, schedules.scheduler
    created = (await api.create_task(USER, body(schedules)))["task"]
    stored = await scheduler.store.get(created["id"])
    assert stored.source_chat_id == schedules.session["chat_id"]
    assert scheduler._scheduler.get_job(stored.id) is not None
    assert (await api.get_task(USER, stored.id))["task"]["prompt"] == stored.prompt
    assert [task["id"] for task in (await api.list_tasks(USER))["tasks"]] == [stored.id]

    edited = (await api.update_task(USER, stored.id, ScheduledTaskUpdate(
        title="Hourly report", schedule_type="interval", interval_seconds=3600,
    )))["task"]
    assert edited["title"] == "Hourly report" and edited["cron_expression"] is None
    assert edited["next_run_at"] is not None
    assert (await api.pause_task(USER, stored.id))["task"]["status"] == "paused"
    assert scheduler._scheduler.get_job(stored.id) is None
    assert (await api.resume_task(USER, stored.id))["task"]["status"] == "active"
    assert scheduler._scheduler.get_job(stored.id) is not None
    assert (await api.delete_task(USER, stored.id))["deleted"] is True
    assert await scheduler.store.get(stored.id) is None
    assert scheduler._scheduler.get_job(stored.id) is None


async def test_invalid_edit_keeps_runtime_row_and_trigger(schedules):
    created = (await schedules.api.create_task(USER, body(schedules)))["task"]
    before = await schedules.scheduler.store.get(created["id"])
    from local_runtime.scheduled_tasks.operations import InvalidSchedule
    with pytest.raises(InvalidSchedule):
        await schedules.api.update_task(USER, before.id, ScheduledTaskUpdate(cron_expression="not cron"))
    assert await schedules.scheduler.store.get(before.id) == before
    assert schedules.scheduler._scheduler.get_job(before.id) is not None


@pytest.mark.parametrize("operation", ["create", "update", "pause", "resume", "delete"])
async def test_observation_only_checks_cannot_mutate_schedules(schedules, operation):
    created = (await schedules.api.create_task(USER, body(schedules)))["task"]
    token = observation_only.set(True)
    try:
        with pytest.raises(PermissionError, match="read-only"):
            if operation == "create":
                await schedules.api.create_task(USER, body(schedules))
            elif operation == "update":
                await schedules.api.update_task(USER, created["id"], ScheduledTaskUpdate(title="Changed"))
            else:
                await getattr(schedules.api, operation + "_task")(USER, created["id"])
        assert len((await schedules.api.list_tasks(USER))["tasks"]) == 1
    finally:
        observation_only.reset(token)
    assert (await schedules.scheduler.store.get(created["id"])).title == "Daily worker report"


async def test_foreign_sources_and_mixed_owner_workspaces_are_not_manageable(runtime, schedules):
    foreign = await runtime.chat_repository.create_chat(workspace_id=schedules.workspace.id, user_id="other-user")
    task = await schedules.scheduler.store.create(
        **body(schedules, source_chat_id=foreign.chat_id).model_dump(),
    )
    assert (await schedules.api.list_tasks(USER))["tasks"] == []
    for action in (schedules.api.get_task, schedules.api.delete_task):
        with pytest.raises(PermissionError):
            await action(USER, task.id)
    assert await schedules.scheduler.store.get(task.id) is not None


async def test_legacy_task_can_be_managed_in_an_exclusively_owned_workspace(schedules):
    task = await schedules.scheduler.store.create(**body(schedules).model_dump())
    assert (await schedules.api.get_task(USER, task.id))["task"]["source_chat_id"] is None
    await schedules.api.delete_task(USER, task.id)
    assert await schedules.scheduler.store.get(task.id) is None


async def test_identity_switch_and_disabled_manager_do_not_reveal_tasks(runtime, schedules):
    await schedules.api.create_task(USER, body(schedules))
    runtime.settings.default_user_id = "other-user"
    with pytest.raises(PermissionError):
        await schedules.api.list_tasks(USER)
    runtime.settings.default_user_id = USER
    await runtime.manager_thread.configure(USER, enabled=False)
    with pytest.raises(PermissionError):
        await schedules.api.list_tasks(USER)


async def test_ordinary_crud_cannot_remove_the_system_daily_job(schedules):
    with pytest.raises(PermissionError, match="system"):
        await schedules.api.delete_task(USER, "manager.daily_rollover")


async def test_create_cannot_forge_another_source_chat(schedules):
    with pytest.raises(PermissionError):
        await schedules.api.create_task(USER, body(schedules, source_chat_id="someone-elses-chat"))
    assert await schedules.scheduler.store.list() == []


@pytest.mark.parametrize("fields, expected_mode, expected_auto", [
    ({}, "edit", True),
    ({"permission_mode": "edit"}, "edit", True),
    ({"permission_mode": "plan"}, "plan", False),
    ({"permission_mode": "dangerous-edit"}, "dangerous-edit", False),
    ({"auto_mode": False}, "edit", False),
    ({"permission_mode": "edit", "auto_mode": False}, "edit", False),
    ({"permission_mode": None}, None, False),
])
async def test_manager_schedule_defaults_auto_and_preserves_explicit_postures(schedules, fields, expected_mode, expected_auto):
    request = body(schedules, **fields)
    supplied = set(request.model_fields_set)
    result = (await schedules.api.create_task(USER, request))["task"]
    assert (result["permission_mode"], result["auto_mode"]) == (expected_mode, expected_auto)
    assert request.model_fields_set == supplied


@pytest.mark.parametrize("boundary", ["before_fire", "preferences"])
async def test_manager_schedules_cannot_run_under_a_different_signed_in_account(runtime, schedules, monkeypatch, boundary):
    created = (await schedules.api.create_task(USER, body(schedules, llm_id="test-model")))["task"]

    async def fixture_turn(_chat_id, **_kwargs):
        yield {"type": "done", "finish_reason": "stop"}

    monkeypatch.setattr(runtime, "run_prompt", fixture_turn)
    if boundary == "before_fire":
        runtime.settings.default_user_id = "other-user"
    else:
        preferences = schedules.scheduler._workspace_default_preferences

        async def switched(workspace_id):
            result = await preferences(workspace_id)
            runtime.settings.default_user_id = "other-user"
            return result

        monkeypatch.setattr(schedules.scheduler, "_workspace_default_preferences", switched)
    await schedules.scheduler._execute(created["id"], manual=True)
    assert await runtime.store.list_chats("other-user") == []
    task = await schedules.scheduler.store.get(created["id"])
    assert task.status == "active" and task.consecutive_failures == 0
    [run] = await schedules.scheduler.store.list_runs(task.id)
    assert run.chat_id is None and run.outcome == "skipped_missed"


@pytest.mark.parametrize("manager_enabled", [False, True])
async def test_manager_created_task_remains_an_ordinary_runtime_schedule(runtime, schedules, monkeypatch, manager_enabled):
    created = (await schedules.api.create_task(USER, body(schedules, llm_id="test-model")))["task"]
    await runtime.manager_thread.configure(USER, enabled=manager_enabled)

    async def fixture_turn(_chat_id, **_kwargs):
        yield {"type": "done", "finish_reason": "stop"}

    monkeypatch.setattr(runtime, "run_prompt", fixture_turn)
    await schedules.scheduler._execute(created["id"], manual=True)
    [run] = await schedules.scheduler.store.list_runs(created["id"])
    assert run.outcome == "success"
    chat = await runtime.store.get_chat_by_id(run.chat_id)
    assert chat.user_id == USER and not chat.chat_id.startswith("manager_")
