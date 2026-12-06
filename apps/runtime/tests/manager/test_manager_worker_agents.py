"""Space Assistant puts workers on other agents the way the composer switches a chat."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.acp.registry import HarnessRegistry
from local_runtime.persistence.sql.models import RuntimeMetadataModel
from local_runtime.schemas.common import ComposerPreferences
from sqlalchemy import select
from tests.manager import test_manager_service as fixtures
from tests.manager import test_manager_worker_controls as controls

runtime = fixtures.runtime
configured = controls.configured
USER = controls.USER


@pytest.fixture
def agents(runtime, tmp_path: Path) -> HarnessRegistry:
    runtime.harnesses = HarnessRegistry({
        "example": AcpHarnessConfig(name="example", command=sys.executable, args=("-c", "pass")),
        "missing": AcpHarnessConfig(name="missing", command=str(tmp_path / "no-such-agent")),
    }, data_dir=tmp_path / "agents")
    return runtime.harnesses


async def preferences(runtime, chat_id: str) -> dict:
    return (await runtime.store.get_chat_by_id(chat_id)).metadata["composer_preferences"]


async def test_the_manager_lists_cairnly_and_the_enabled_agents(configured, agents):
    service, *_ = configured
    listed = {item["id"]: item for item in (await service.list_agents(USER))["agents"]}
    assert listed["cairnly"] == {"id": "cairnly", "label": "Cairnly", "available": True, "reason": None, "goals": True}
    assert listed["example"]["available"] is True
    assert listed["example"]["goals"] is False
    assert listed["missing"]["available"] is False


async def test_a_new_worker_runs_on_the_agent_asked_for_and_keeps_the_cairnly_model(configured, agents, runtime):
    service, _session, workspace, _worker = configured
    created = await service.create_chat(USER, workspace["id"], title="Agent worker", agent="example")
    prefs = await preferences(runtime, created["chat_id"])
    assert created["agent"] == "example"
    # The agent's own default mode, not Cairnly's reviewer; the Cairnly model stays for a switch back.
    assert (prefs["harness_id"], prefs["mode"], prefs["auto_mode"], prefs["llm_id"]) == (
        "example", "edit", False, "test-model",
    )
    overview = await service.overview(USER)
    agents_by_chat = {chat["chat_id"]: chat["agent"] for chat in overview["chats"]}
    assert agents_by_chat[created["chat_id"]] == "example"
    assert agents_by_chat[configured[3]["chat_id"]] == "cairnly"


@pytest.mark.parametrize("agent,mode,error", [
    ("nobody", None, "Unknown agent"),
    ("missing", None, "not installed"),
    ("example", "edit", "Auto .* or Plan"),
    ("example", "dangerous-edit", "Auto .* or Plan"),
])
async def test_no_worker_is_created_on_an_agent_it_cannot_run_as_asked(configured, agents, runtime, agent, mode, error):
    service, _session, workspace, _worker = configured
    before = await runtime.chat_repository.list_chats(workspace_id=workspace["id"])
    with pytest.raises(ValueError, match=error):
        await service.create_chat(USER, workspace["id"], agent=agent, mode=mode)
    assert len(await runtime.chat_repository.list_chats(workspace_id=workspace["id"])) == len(before)


async def test_switching_a_worker_keeps_plan_and_switching_back_restores_auto(configured, agents, runtime):
    service, _session, _workspace, worker = configured
    await service.update_chat(USER, worker["chat_id"], mode="plan")
    moved = (await service.update_chat(USER, worker["chat_id"], agent="example"))["composer_preferences"]
    assert (moved["harness_id"], moved["mode"], moved["auto_mode"], moved["llm_id"]) == (
        "example", "plan", False, "test-model",
    )
    back = (await service.update_chat(USER, worker["chat_id"], agent="cairnly", mode="auto"))["composer_preferences"]
    assert (back["harness_id"], back["mode"], back["auto_mode"]) == ("cairnly", "edit", True)


async def test_a_running_worker_keeps_its_agent_until_its_turn_ends(configured, agents, runtime):
    service, _session, _workspace, worker = configured
    async with runtime._admit_chat_turn(worker["chat_id"]):
        with pytest.raises(ValueError, match="turn to finish"):
            await service.update_chat(USER, worker["chat_id"], agent="example")
    assert (await preferences(runtime, worker["chat_id"]))["harness_id"] == "cairnly"
    # A rename does not change the agent, so it does not wait for the turn.
    async with runtime._admit_chat_turn(worker["chat_id"]):
        renamed = await service.update_chat(USER, worker["chat_id"], title="Renamed")
    assert renamed["title"] == "Renamed"


async def test_goals_need_a_cairnly_worker_and_a_refused_goal_leaves_no_watch(configured, agents, runtime, monkeypatch):
    service, _session, workspace, _worker = configured
    monkeypatch.setattr(service.controls, "_require_bound", lambda: None)
    created = await service.create_chat(USER, workspace["id"], agent="example")
    with pytest.raises(ValueError, match="Goals run on Cairnly workers"):
        await service.start_goal(USER, created["chat_id"], "All tests pass", max_rounds=2)
    async with runtime.session_factory() as session:
        watch = await session.scalar(select(RuntimeMetadataModel.key).where(
            RuntimeMetadataModel.key.startswith("manager-dispatch-watch:" + created["chat_id"] + ":", autoescape=True),
        ))
    assert watch is None


async def test_a_goal_refused_before_dispatch_releases_its_watch(configured, runtime, monkeypatch):
    service, _session, _workspace, worker = configured
    monkeypatch.setattr(service.controls, "_require_bound", lambda: None)
    with pytest.raises(ValueError, match="positive"):
        await service.start_goal(USER, worker["chat_id"], "All tests pass", max_tokens=0)
    async with runtime.session_factory() as session:
        watch = await session.scalar(select(RuntimeMetadataModel.key).where(
            RuntimeMetadataModel.key.startswith("manager-dispatch-watch:" + worker["chat_id"] + ":", autoescape=True),
        ))
    assert watch is None


async def test_space_manager_itself_stays_on_cairnly(configured, agents, runtime):
    _service, session, _workspace, _worker = configured
    await runtime.chat_repository.update_chat(
        session["chat_id"], user_id=USER,
        composer_preferences=ComposerPreferences(harness_id="example", llm_id="test-model"),
    )
    prefs = await preferences(runtime, session["chat_id"])
    # Empty agent options are left out of the stored preferences.
    assert (prefs["harness_id"], prefs.get("harness_options")) == ("cairnly", None)
