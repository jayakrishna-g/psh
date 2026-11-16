"""Scheduler tools as the chat agent sees them."""

from __future__ import annotations

from typing import Any

import pytest
from local_runtime.scheduled_tasks import agent_tools
from pydantic_ai import ModelRetry

from tests.scheduled_tasks.fakes import _make_task

#: The chat the toolset under test is bound to.
CHAT_ID = "chat_under_test"


@pytest.fixture
def tools(scheduler_env):
    agent_tools.install(scheduler_env.service)
    toolset = agent_tools.build_scheduler_toolset(
        workspace_id=scheduler_env.workspace.id, chat_id=CHAT_ID
    )
    yield toolset
    agent_tools.install(None)


def _call(toolset, name: str, **kwargs: Any):
    return toolset.tools[name].function(**kwargs)


async def _other_workspace(env, tmp_path) -> Any:
    root = tmp_path / "other-ws"
    root.mkdir()
    return await env.manager.workspace_store.upsert(str(root))


def test_the_toolset_is_exactly_the_documented_one(tools):
    assert set(tools.tools) == agent_tools.SCHEDULER_TOOL_NAMES


def test_only_standing_changes_ask_first(tools):
    """Create and delete are standing configuration; the rest are reads or
    each other's undo. Asking for pause would only train the user to click
    through the prompt that matters."""
    asks = {name for name, tool in tools.tools.items() if tool.requires_approval}
    assert asks == {"create_scheduled_task", "delete_scheduled_task"}


async def test_create_makes_the_same_task_the_form_would(tools, scheduler_env):
    result = await _call(
        tools,
        "create_scheduled_task",
        title="Morning MR summary",
        instructions="Summarize my open merge requests.",
        schedule_type="cron",
        cron_expression="0 9 * * 1-5",
        timezone="Asia/Shanghai",
    )

    stored = await scheduler_env.store.get(result["id"])
    assert stored is not None
    assert stored.workspace_id == scheduler_env.workspace.id
    assert stored.cron_expression == "0 9 * * 1-5"
    assert stored.status == "active"
    # Registered with the trigger engine, not just written down.
    assert stored.next_run_at is not None
    assert result["next_run_at"] == stored.next_run_at
    # Auto unless asked otherwise: the one posture that both acts and
    # finishes unattended. The result reaches the user by notification.
    assert stored.permission_mode == "edit"
    assert stored.auto_mode is True
    assert result["approvals"] == "auto"
    assert stored.delivery == "notify"


async def test_a_task_the_agent_makes_defaults_to_a_new_chat(tools, scheduler_env):
    """The tool's default has to match the form's: a model asked for a daily
    summary must not silently start appending to one chat."""
    result = await _call(
        tools,
        "create_scheduled_task",
        title="Morning MR summary",
        instructions="Summarize my open merge requests.",
        schedule_type="cron",
        cron_expression="0 9 * * 1-5",
    )
    stored = await scheduler_env.store.get(result["id"])
    assert stored.chat_mode == "new"
    assert result["chat_mode"] == "new"


async def test_the_agent_can_put_a_task_in_the_project_chat_it_is_asked_for(
    tools, scheduler_env
):
    """A task that keeps working on one thing needs the same chat each time;
    the tool has to be able to ask for that, and say back what it stored."""
    result = await _call(
        tools,
        "create_scheduled_task",
        title="Migration notes",
        instructions="Bring the migration notes up to date with today's changes.",
        schedule_type="cron",
        cron_expression="0 18 * * 1-5",
        chat_mode="same",
    )
    stored = await scheduler_env.store.get(result["id"])
    assert stored.chat_mode == "same"
    assert result["chat_mode"] == "same"


async def test_interval_is_given_in_minutes(tools, scheduler_env):
    result = await _call(
        tools,
        "create_scheduled_task",
        title="Pipeline check",
        instructions="Check my pipelines.",
        schedule_type="interval",
        interval_minutes=120,
        notify=False,
    )
    stored = await scheduler_env.store.get(result["id"])
    assert stored.interval_seconds == 7200
    assert stored.delivery == "silent"


@pytest.mark.parametrize(
    "fields",
    [
        {"schedule_type": "cron"},
        {"schedule_type": "interval"},
        {"schedule_type": "interval", "interval_minutes": 0},
        {"schedule_type": "one_time"},
    ],
)
async def test_a_schedule_missing_its_value_is_sent_back(tools, scheduler_env, fields):
    with pytest.raises(ModelRetry):
        await _call(tools, "create_scheduled_task", title="t", instructions="i", **fields)
    assert await scheduler_env.store.list() == []


async def test_a_schedule_the_engine_refuses_leaves_nothing_behind(tools, scheduler_env):
    with pytest.raises(ModelRetry, match="Could not create"):
        await _call(
            tools,
            "create_scheduled_task",
            title="t",
            instructions="i",
            schedule_type="cron",
            cron_expression="not a cron",
        )
    assert await scheduler_env.store.list() == []


async def test_list_shows_only_this_workspace(tools, scheduler_env, tmp_path):
    mine = await _make_task(scheduler_env, title="Mine")
    other = await _other_workspace(scheduler_env, tmp_path)
    await _make_task(scheduler_env, title="Theirs", workspace_id=other.id)

    listed = await _call(tools, "list_scheduled_tasks")

    assert [t["id"] for t in listed] == [mine.id]
    assert listed[0]["schedule"]  # readable, not a raw trigger


async def test_pause_and_resume_round_trip(tools, scheduler_env):
    task = await _make_task(scheduler_env, source_chat_id=CHAT_ID)
    scheduler_env.service.register(task)

    paused = await _call(tools, "pause_scheduled_task", task_id=task.id)
    assert paused["status"] == "paused"
    assert paused["next_run_at"] is None

    resumed = await _call(tools, "resume_scheduled_task", task_id=task.id)
    assert resumed["status"] == "active"
    assert resumed["next_run_at"] is not None


async def test_delete_removes_the_task(tools, scheduler_env):
    task = await _make_task(scheduler_env, title="Old digest", source_chat_id=CHAT_ID)
    message = await _call(tools, "delete_scheduled_task", task_id=task.id)
    assert "Old digest" in message
    assert await scheduler_env.store.get(task.id) is None
    # Same lifecycle fact the desktop's delete publishes.
    assert [c["reason"] for c in scheduler_env.publisher.cancelled] == ["deleted"]


@pytest.mark.parametrize(
    "name", ["pause_scheduled_task", "resume_scheduled_task", "delete_scheduled_task"]
)
async def test_a_task_in_another_workspace_is_out_of_reach(
    tools, scheduler_env, tmp_path, name
):
    other = await _other_workspace(scheduler_env, tmp_path)
    theirs = await _make_task(
        scheduler_env, workspace_id=other.id, source_chat_id=CHAT_ID
    )

    with pytest.raises(ModelRetry, match="No scheduled task"):
        await _call(tools, name, task_id=theirs.id)
    assert await scheduler_env.store.get(theirs.id) is not None


async def test_an_unknown_id_points_the_model_at_list(tools):
    with pytest.raises(ModelRetry, match="list_scheduled_tasks"):
        await _call(tools, "pause_scheduled_task", task_id="nope")


async def test_no_tools_without_a_running_scheduler():
    agent_tools.install(None)
    assert await agent_tools.scheduler_tools_allowed("chat_1") is False


async def test_an_ordinary_chat_gets_the_tools(tools):
    assert await agent_tools.scheduler_tools_allowed("chat_ordinary") is True


async def test_a_scheduled_runs_own_chat_does_not(tools, scheduler_env):
    """A run that could schedule more runs is a loop nobody is watching."""
    task = await _make_task(scheduler_env)
    await scheduler_env.store.start_run(task.id, chat_id="chat_from_a_run")

    assert await agent_tools.scheduler_tools_allowed("chat_from_a_run") is False


async def test_a_call_after_shutdown_fails_cleanly(tools):
    agent_tools.install(None)
    with pytest.raises(ModelRetry, match="not running"):
        await _call(tools, "list_scheduled_tasks")

@pytest.mark.parametrize(
    ("approvals", "mode", "auto"),
    [
        ("auto", "edit", True),
        ("plan", "plan", False),
        ("ask", "edit", False),
        ("bypass", "dangerous-edit", False),
    ],
)
async def test_each_posture_is_stored_as_the_pair_it_means(
    tools, scheduler_env, approvals, mode, auto
):
    result = await _call(
        tools,
        "create_scheduled_task",
        title="t",
        instructions="i",
        schedule_type="cron",
        cron_expression="0 9 * * *",
        approvals=approvals,
    )
    stored = await scheduler_env.store.get(result["id"])
    assert (stored.permission_mode, stored.auto_mode) == (mode, auto)
    # And it is named back the way the tool takes it, so a later call can
    # repeat what it reads.
    assert result["approvals"] == approvals


async def test_a_task_it_creates_belongs_to_this_chat(tools, scheduler_env):
    """Creating through the tool records the chat, so later calls in the same
    conversation can find the task again as its own."""
    result = await _call(
        tools,
        "create_scheduled_task",
        title="Morning MR summary",
        instructions="Summarize my open merge requests.",
        schedule_type="cron",
        cron_expression="0 9 * * 1-5",
    )

    stored = await scheduler_env.store.get(result["id"])
    assert stored.source_chat_id == CHAT_ID
    assert result["created_here"] is True


@pytest.mark.parametrize(
    "name", ["pause_scheduled_task", "resume_scheduled_task", "delete_scheduled_task"]
)
async def test_a_task_from_another_chat_is_refused_without_a_retry(
    tools, scheduler_env, name
):
    """A conversation reaches the tasks it scheduled, not the ones the user set
    up elsewhere -- and the refusal is returned, not raised.

    ModelRetry tells the model to try again, and no corrected call can succeed
    here. On delete it is worse: the check runs after the user has approved, so
    a retry re-prompts for the same doomed approval. A return value lets the
    model report it and stop.
    """
    theirs = await _make_task(scheduler_env, source_chat_id="chat_somewhere_else")

    refusal = await _call(tools, name, task_id=theirs.id)

    assert isinstance(refusal, str)
    assert "not created in this chat" in refusal
    still_there = await scheduler_env.store.get(theirs.id)
    assert still_there is not None
    assert still_there.status == "active"


async def test_a_task_the_user_made_in_the_panel_is_left_alone(tools, scheduler_env):
    """A task with no source chat was scheduled from the task list itself; no
    conversation owns it."""
    theirs = await _make_task(scheduler_env, title="Nightly backup")

    refusal = await _call(tools, "delete_scheduled_task", task_id=theirs.id)

    assert "Scheduled Tasks" in refusal
    assert await scheduler_env.store.get(theirs.id) is not None


async def test_list_says_which_tasks_this_chat_can_change(tools, scheduler_env):
    """The whole workspace is still readable -- the user asks a chat what is
    scheduled -- but each row says whether this chat may change it."""
    mine = await _make_task(scheduler_env, title="Mine", source_chat_id=CHAT_ID)
    theirs = await _make_task(scheduler_env, title="Theirs")

    listed = {t["id"]: t["created_here"] for t in await _call(tools, "list_scheduled_tasks")}

    assert listed == {mine.id: True, theirs.id: False}


async def test_the_builder_binds_the_tools_to_its_own_chat(tools, scheduler_env):
    """The chat id a ChatRuntimeBuilder holds is the one its tools enforce.

    Every test above builds the toolset itself, so all of them would still pass
    if the builder passed the wrong chat id or an empty one -- and an empty one
    makes every task read as someone else's. This is the only place the chat id
    enters the toolset, so it is tested through the builder.

    (``tools`` is requested for the install/uninstall of the service it does.)
    """
    from local_runtime.chat.runtime_builder import ChatRuntimeBuilder
    from local_runtime.chat.services import ChatServices

    # None for everything this path does not reach, as tests/mcp/test_desktop_host
    # does for the same builder.
    builder = ChatRuntimeBuilder(
        chat_id="chat_the_builder_was_made_for",
        services=ChatServices(
            chat_store=None,
            chat_service=None,
            workspace_store=None,
            workspace_registry=None,
            message_store=None,
            chat_meta_store=None,
            auth=None,
            settings=None,
            gateway_url="",
            session_factory=None,
        ),
    )
    built = await builder._scheduler_toolset(scheduler_env.workspace.id)
    assert built is not None, "an ordinary chat gets the scheduler tools"

    mine = await _make_task(
        scheduler_env, title="Mine", source_chat_id="chat_the_builder_was_made_for"
    )
    theirs = await _make_task(scheduler_env, title="Theirs", source_chat_id=CHAT_ID)

    assert (await _call(built, "pause_scheduled_task", task_id=mine.id))["status"] == "paused"
    assert "not created in this chat" in await _call(
        built, "pause_scheduled_task", task_id=theirs.id
    )
