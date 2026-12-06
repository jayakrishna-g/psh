"""Integration: the approval round-trip in ``edit`` mode.

In edit mode write requires approval: the turn emits an ``approval_request``
wire event and pauses; the client resolves it (approve), and the turn resumes,
executes the tool, and finishes. Driven through ``SessionManager.run_prompt`` —
the real socket path that binds the per-turn stream the request travels on.
"""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.harness.tools.approval import (
    _clear_all_pending_for_tests,
    resolve_approval,
)
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.settings import RuntimeSettings
from pydantic_ai.models.test import TestModel
from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent, _compact_on_next_request

pytestmark = pytest.mark.approval


async def _wait_for_state(agent, state, *, tries: int = 250) -> None:
    for _ in range(tries):
        if agent.state == state:
            return
        await asyncio.sleep(0.02)
    raise AssertionError(f"agent never reached {state}; stuck at {agent.state}")


async def test_edit_mode_write_requires_and_honors_approval(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "approved.txt", "content": "yes"}),
            text_step("written"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    manager._get_or_build_agent = _factory

    events: list[dict] = []
    resolved: list[str] = []

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write approved.txt"):
            events.append(ev)
            if ev.get("type") == "approval_request":
                request_id = ev["request_id"]
                decisions = {
                    call["tool_call_id"]: ApprovalDecision(approved=True)
                    for call in ev["tool_calls"]
                }
                resolve_approval(
                    request_id,
                    ApprovalResponseMessage(request_id=request_id, decisions=decisions),
                )
                resolved.append(request_id)

    await asyncio.wait_for(_consume(), timeout=15.0)

    types = [e.get("type") for e in events]
    assert resolved, "expected an approval_request to resolve"
    assert "approval_request" in types
    assert types[-1] == "done"
    # Approval honored -> the file was actually written.
    assert (ws / "approved.txt").read_text() == "yes"


@pytest.mark.parametrize("compacts", [False, True])
async def test_resume_after_restart_completes_suspended_turn(
    seeded: SeededStore, tmp_path: Path, compacts: bool
) -> None:
    """A turn suspended at approval survives a runtime restart: the checkpoint
    is written at the WAITING boundary, and after the in-memory future is gone a
    fresh agent resumes from disk, executes the tool, and finishes the turn.

    With ``compacts`` the resumed run is over its context window. It has no new
    prompt, so it compacts inside the model request after the approved tool,
    never before its deferred results are applied."""
    ws = tmp_path / "wsroot"
    ws.mkdir()
    # One shared script — agent1 consumes the tool step, agent2 the text step.
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "resumed.txt", "content": "ok"}),
            text_step("written"),
        ]
    )
    from types import SimpleNamespace as _NS
    from unittest.mock import AsyncMock as _AsyncMock

    agent1 = _build_turn_agent(seeded, ws, llm, mode="edit")
    agent2 = _build_turn_agent(
        seeded, ws, llm, mode="edit", subagent_model=TestModel() if compacts else None,
    )
    if compacts:
        _compact_on_next_request(agent2)
    # The restart path must force-heal the MCP pool BEFORE building agent2:
    # the build assembles toolsets from currently-connected servers only, so
    # a server dead since the checkpoint would leave the approved tool
    # permanently missing from the resumed run.
    restart_heal = _AsyncMock(return_value={})
    agent2.workspace = _NS(
        heal_mcp=restart_heal,
        get_tool_ui_info=lambda name: None,
        detach_chat_agent=lambda chat_id: None,
    )
    manager = build_seeded_manager(seeded, tmp_path)

    agents = iter([agent1, agent2])

    async def _factory(chat_id: str):
        return next(agents)

    manager._get_or_build_agent = _factory

    # ── Phase 1: run until the turn suspends at approval, then "restart". ──
    captured: dict = {}

    async def _run_until_approval() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write resumed.txt"):
            if ev.get("type") == "approval_request":
                captured.update(ev)
                return  # abandon the paused turn — simulates a shutdown

    await asyncio.wait_for(_run_until_approval(), timeout=15.0)

    assert captured, "expected an approval_request"
    pending = await seeded.message_store.read_pending_approval(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    assert pending is not None and pending.request_id == captured["request_id"]
    assert not (ws / "resumed.txt").exists()  # tool did not run yet

    # Process restart: in-memory approval futures do not survive.
    _clear_all_pending_for_tests()

    # ── Phase 2: the client's approval arrives; resume from the checkpoint. ──
    response = ApprovalResponseMessage(
        request_id=captured["request_id"],
        decisions={
            call["tool_call_id"]: ApprovalDecision(approved=True)
            for call in captured["tool_calls"]
        },
    )
    events: list[dict] = []

    async def _resume() -> None:
        async for ev in manager.resume_pending_approval(seeded.chat_id, response):
            events.append(ev)

    await asyncio.wait_for(_resume(), timeout=15.0)

    assert [e.get("type") for e in events][-1] == "done"
    assert (ws / "resumed.txt").read_text() == "ok"  # tool ran on resume
    restart_heal.assert_awaited_with(force=True)  # healed before the build
    # The checkpoint was consumed.
    assert (
        await seeded.message_store.read_pending_approval(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        )
        is None
    )
    if compacts:
        from pydantic_ai.messages import ToolCallPart, ToolReturnPart

        lines = await seeded.message_store.read_ui_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        )
        assert sum(line.get("kind") == "compaction" for line in lines) == 1
        history = await seeded.message_store.read_agent_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        )
        parts = [part for message in history for part in message.parts]
        # The approved call and its result stay in the turn, though the
        # compacted request sent the summary in their place.
        assert [p.tool_call_id for p in parts if isinstance(p, ToolCallPart)] == ["call-1"]
        assert [p.tool_call_id for p in parts if isinstance(p, ToolReturnPart)] == ["call-1"]
        assert "write resumed.txt" in repr(history)
        assert "written" in repr(history)
        # The compacted request carries the resumed prompt once, not twice.
        sent = [part for message in llm.received[-1] for part in message.parts]
        assert sum("write resumed.txt" in str(getattr(p, "content", "")) for p in sent) == 1


async def test_graceful_drain_stops_and_persists_in_flight_turn(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """A graceful shutdown drains in-flight turns: an approval-paused turn is
    stopped and persisted as `interrupted` (its tool never runs; the app, not
    the user, stopped it), instead of being hard-cancelled with partial work
    dropped."""
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "drained.txt", "content": "no"}),
            text_step("done"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory():
        return agent

    # Register the real agent so drain_active_turns sees it as active.
    await manager.chat_agents.get_or_create(seeded.chat_id, _factory)

    events: list[dict] = []

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write drained.txt"):
            events.append(ev)

    consumer = asyncio.create_task(_consume())
    try:
        await _wait_for_state(agent, ChatAgentState.WAITING_FOR_APPROVAL)

        stopped = await manager.drain_active_turns(timeout=10.0)
        await asyncio.wait_for(consumer, timeout=10.0)
    finally:
        consumer.cancel()

    assert stopped == 1
    assert manager.holding_new_turns is True  # new turns held after a drain
    assert not (ws / "drained.txt").exists()  # the tool never ran

    records = load_for_ui(
        await seeded.message_store.read_ui_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        ),
        chat_id=seeded.chat_id,
    )
    assistant = [r for r in records if r["role"] == "assistant"][-1]
    assert assistant["finish_reason"] == "interrupted"
    assert agent.state == ChatAgentState.IDLE


async def test_resume_after_restart_with_prior_tool_calls(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """Regression: a turn that runs a non-deferred tool (read) BEFORE the
    deferred approval must still resume after a restart. The reconstructed
    deferred results must cover ONLY the deferred call — not the already-executed
    read — else pydantic-ai raises "Tool call results need to be provided for all
    deferred tool calls"."""
    ws = tmp_path / "wsroot"
    ws.mkdir()
    (ws / "input.txt").write_text("hello")
    # read (auto-allowed) runs first; write then needs approval.
    llm = ScriptedLLM(
        [
            tool_step("read", {"path": "input.txt"}, call_id="call-read"),
            tool_step("write", {"path": "out.txt", "content": "ok"}, call_id="call-write"),
            text_step("done"),
        ]
    )
    agent1 = _build_turn_agent(seeded, ws, llm, mode="edit")
    agent2 = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)
    agents = iter([agent1, agent2])

    async def _factory(chat_id: str):
        return next(agents)

    manager._get_or_build_agent = _factory

    captured: dict = {}

    async def _run_until_approval() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="read then write"):
            if ev.get("type") == "approval_request":
                captured.update(ev)
                return

    await asyncio.wait_for(_run_until_approval(), timeout=15.0)
    assert captured, "expected an approval_request"
    # Only the write is deferred — the read already ran.
    assert {c["tool_call_id"] for c in captured["tool_calls"]} == {"call-write"}
    assert not (ws / "out.txt").exists()

    _clear_all_pending_for_tests()  # simulate restart: in-memory future gone

    response = ApprovalResponseMessage(
        request_id=captured["request_id"],
        decisions={"call-write": ApprovalDecision(approved=True)},
    )
    events: list[dict] = []

    async def _resume() -> None:
        async for ev in manager.resume_pending_approval(seeded.chat_id, response):
            events.append(ev)

    await asyncio.wait_for(_resume(), timeout=15.0)

    # Without the fix this raises the "all deferred tool calls" error mid-resume.
    assert [e.get("type") for e in events][-1] == "done"
    assert (ws / "out.txt").read_text() == "ok"


def _sabotage_with_taskgroup_error(agent) -> None:
    """Make the CURRENT pydantic-ai agent behave like one whose MCP toolsets
    were torn down mid-wait (workspace refresh/eviction): the next run dies
    inside anyio task-group machinery before any tool executes."""
    stale = agent._agent

    def _dead_toolsets(*args, **kwargs):
        async def _gen():
            raise ExceptionGroup(
                "unhandled errors in a TaskGroup (1 sub-exception)",
                [ConnectionResetError("Connection reset by peer")],
            )
            yield  # pragma: no cover — makes this an async generator

        return aclosing(_gen())

    stale.run_stream_events = _dead_toolsets


async def test_incident_stale_resume_surfaces_leaf_error_without_replaying_tool_boundary(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """Repro of the field incident: approve after the agent's toolsets went
    stale mid-wait. The turn still fails (the stale agent is broken) but the
    wire error must carry the REAL leaf exception — not the opaque
    'unhandled errors in a TaskGroup'. Whole-turn replay remains forbidden after
    the approval/tool boundary, even when the leaf error is transient."""
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "stale.txt", "content": "x"}),
            text_step("done"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    manager._get_or_build_agent = _factory

    events: list[dict] = []

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write stale.txt"):
            events.append(ev)
            if ev.get("type") == "approval_request":
                # Mid-wait sabotage: toolsets die (refresh/eviction), then the
                # user approves. NO invalidate() here — this is the unfixed
                # mechanism, minus the rebuild escape hatch.
                _sabotage_with_taskgroup_error(agent)
                decisions = {
                    call["tool_call_id"]: ApprovalDecision(approved=True)
                    for call in ev["tool_calls"]
                }
                resolve_approval(
                    ev["request_id"],
                    ApprovalResponseMessage(request_id=ev["request_id"], decisions=decisions),
                )

    await asyncio.wait_for(_consume(), timeout=30.0)

    errors = [e for e in events if e.get("type") == "error"]
    assert errors, "expected the stale resume to surface an error event"
    # The leaf exception reaches the wire — the TaskGroup wrapper is unwrapped.
    assert any("Connection reset" in str(e.get("error")) for e in errors), errors
    assert all("unhandled errors in a TaskGroup" not in str(e.get("error")) for e in errors), errors
    # A transient toolset failure cannot justify replaying the whole turn.
    assert not any(
        e.get("type") == "status" and e.get("status") == "retrying" for e in events
    )
    assert not (ws / "stale.txt").exists()


@pytest.mark.parametrize("with_steering", [None, "before", "during"])
async def test_approval_resume_rebuilds_invalidated_agent(
    seeded: SeededStore, tmp_path: Path, with_steering: str | None
) -> None:
    """THE fix for the field incident: a workspace refresh during the approval
    wait invalidates the agent (stale MCP toolsets). On approval, the runtime
    must rebuild before resuming — the turn then completes instead of dying
    with 'unhandled errors in a TaskGroup'."""
    from local_runtime.chat.steering import SteeringCapability
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore
    from pydantic_ai import Agent, DeferredToolRequests
    from cairnly_sdk.client.ws_protocol import PromptMessage

    from tests.integration.llm_mock import user_prompts

    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "rebuilt.txt", "content": "ok"}),
            text_step("done"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)
    agent._steering_queue = SqliteSteeringQueueStore(seeded.session_factory)

    # Rebuild-capable _build: a fresh pydantic-ai Agent per build, so the
    # resume-rebuild discards the sabotaged one (mirrors a real rebuild binding
    # fresh toolsets from the refreshed workspace).
    original_build = agent._build
    builds = {"count": 0}

    async def rebuilding_build() -> None:
        await original_build()
        agent._capabilities = [*agent._capabilities, SteeringCapability()]
        agent._agent = Agent(
            llm.model,
            capabilities=agent._capabilities,
            deps_type=HarnessDeps,
            output_type=[str, DeferredToolRequests],
        )
        builds["count"] += 1

    agent._build = rebuilding_build

    async def _factory(chat_id: str):
        return agent

    manager._get_or_build_agent = _factory

    events: list[dict] = []

    async def enqueue_steering():
        await agent._steering_queue.enqueue(PromptMessage(
            chat_id=seeded.chat_id, prompt="Use the updated requirement",
        ), source="user")
        await agent._steering_queue.enqueue(PromptMessage(
            chat_id=seeded.chat_id, prompt='<runtime_context kind="task_notification"><task>done</task></runtime_context>',
            runtime_event={"kind": "task_notification", "event_id": "approval-task", "summary": "Task finished."},
        ))

    if with_steering == "before":
        await enqueue_steering()

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write rebuilt.txt"):
            events.append(ev)
            if ev.get("type") == "approval_request":
                # The mid-wait workspace refresh: toolsets die AND the agent is
                # invalidated (Workspace.refresh() invalidates attached agents).
                _sabotage_with_taskgroup_error(agent)
                agent.invalidate()
                if with_steering == "during":
                    await enqueue_steering()
                decisions = {
                    call["tool_call_id"]: ApprovalDecision(approved=True)
                    for call in ev["tool_calls"]
                }
                resolve_approval(
                    ev["request_id"],
                    ApprovalResponseMessage(request_id=ev["request_id"], decisions=decisions),
                )

    await asyncio.wait_for(_consume(), timeout=30.0)

    types = [e.get("type") for e in events]
    assert types[-1] == "done", f"resume should complete after rebuild; events: {types}"
    assert (ws / "rebuilt.txt").read_text() == "ok"  # the approved tool ran
    assert builds["count"] >= 2, "expected a pre-resume rebuild"
    assert not any(t == "error" for t in types), types

    if with_steering:
        assert user_prompts(llm.last_messages).count("Use the updated requirement") == 1
        assert "Use the updated requirement" in user_prompts(llm.last_messages)
        assert any('kind="task_notification"' in prompt for prompt in user_prompts(llm.last_messages))
        assert await agent._steering_queue.list(seeded.chat_id) == []
        records = load_for_ui(await seeded.message_store.read_ui_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id,
        ), chat_id=seeded.chat_id)
        assert any(r["content"] == "Use the updated requirement" and r["metadata"]["kind"] == "steered" for r in records)
        assert any(r["content"] == "Task finished." and r["role"] == "status" for r in records)
        assert 'kind="steering"' not in str(records)


async def test_approval_resume_heals_mcp_pool(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """Before continuing a turn after approval, the runtime force-heals the
    workspace's MCP pool: sessions routinely die during long waits WITHOUT
    anything invalidating the agent (SSE idle timeouts, sleep) — the last
    remaining path to the opaque post-approval TaskGroup crash.

    The heal must run BEFORE any invalidation rebuild: a rebuild sees only
    currently-connected servers, so healing after it would leave the fresh
    toolset permanently missing a revived server."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock as _AsyncMock

    from local_runtime.workspace.workspace import Workspace

    # The agent resolves the hook by name (getattr) — pin the contract to the
    # real Workspace so a rename can't silently disable the feature.
    assert callable(getattr(Workspace, "heal_mcp", None))

    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "healed.txt", "content": "ok"}),
            text_step("done"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")

    order: list[str] = []
    heal = _AsyncMock(side_effect=lambda **kwargs: order.append("heal"))
    # The harness leaves agent.workspace unset; give it just what the turn
    # touches — the heal hook plus the tool_result UI-enrichment lookup.
    agent.workspace = SimpleNamespace(
        heal_mcp=heal,
        get_tool_ui_info=lambda name: None,
        detach_chat_agent=lambda chat_id: None,
    )
    original_build = agent._build

    async def _recording_build() -> None:
        order.append("build")
        await original_build()

    agent._build = _recording_build
    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    manager._get_or_build_agent = _factory

    events: list[dict] = []

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write healed.txt"):
            events.append(ev)
            if ev.get("type") == "approval_request":
                # Invalidate mid-wait (as a workspace refresh would) so the
                # post-approval path exercises heal + rebuild ordering.
                agent._invalidated = True
                decisions = {
                    call["tool_call_id"]: ApprovalDecision(approved=True)
                    for call in ev["tool_calls"]
                }
                resolve_approval(
                    ev["request_id"],
                    ApprovalResponseMessage(request_id=ev["request_id"], decisions=decisions),
                )

    await asyncio.wait_for(_consume(), timeout=15.0)

    assert [e.get("type") for e in events][-1] == "done"
    heal.assert_awaited_once_with(force=True)
    assert (ws / "healed.txt").read_text() == "ok"
    # The initial turn build happens first; post-approval the heal must
    # precede the invalidation rebuild.
    assert order[0] == "build"  # turn-start build
    assert order[1:] == ["heal", "build"], order


async def test_auto_question_timeout_continues_turn_with_away_tool_result(seeded, tmp_path, monkeypatch):
    from local_runtime.composer import normalize_composer_preferences
    from local_runtime.customization.auto_mode import AutoModePreferences, AutoModePreferencesStore

    from tests.integration.llm_mock import tool_returns

    ws = tmp_path / 'ws'
    ws.mkdir()
    llm = ScriptedLLM([
        tool_step('ask_user_question', {'questions': [{'question': 'Which approach?', 'header': 'Approach'}]}),
        text_step('I chose a reversible approach and completed the task.'),
    ])
    agent = _build_turn_agent(seeded, ws, llm, mode='edit')
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.harness.tools.ask_user import build_ask_user_toolset
    from pydantic_ai import Agent, DeferredToolRequests
    original_build = agent._build
    async def build_with_questions():
        await original_build()
        agent._agent = Agent(llm.model, capabilities=agent._capabilities,
                             toolsets=[build_ask_user_toolset()], deps_type=HarnessDeps,
                             output_type=[str, DeferredToolRequests])
    agent._build = build_with_questions
    monkeypatch.setenv('CAIRNLY_DATA_DIR', str(seeded.data_root))
    agent._settings = RuntimeSettings(dev_mode=True)
    agent._composer_prefs = normalize_composer_preferences({'mode': 'edit', 'auto_mode': True})
    AutoModePreferencesStore(agent._settings.resolved_data_dir).write(AutoModePreferences(
        question_timeout_enabled=True, question_timeout_seconds=10,
    ))
    manager = build_seeded_manager(seeded, tmp_path)
    async def factory(chat_id):
        return agent
    manager._get_or_build_agent = factory
    events = []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(seeded.chat_id, prompt='Complete the task'):
            events.append(event)
    assert any(e.get('type') == 'approval_request' for e in events)
    assert events[-1]['type'] == 'done'
    assert llm.steps_taken == 2
    assert 'User is away pick wisely and complete the task' in str(tool_returns(llm.received[1]))
    assert await seeded.message_store.read_pending_approval(workspace_id=seeded.workspace_id, chat_id=seeded.chat_id) is None


# ── questions in a goal run ──────────────────────────────────────────────────


async def _question_turn(seeded, tmp_path, monkeypatch, *, auto_mode, goal_running, enabled):
    """One turn that asks a question, with Auto mode and a running goal as
    given. A question that carries no deadline is answered, so a turn that
    would wait for the user still finishes."""

    from local_runtime.composer import normalize_composer_preferences
    from local_runtime.customization.auto_mode import AutoModePreferences, AutoModePreferencesStore
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.harness.tools.ask_user import build_ask_user_toolset
    from pydantic_ai import Agent, DeferredToolRequests

    ws = tmp_path / 'ws'
    ws.mkdir()
    llm = ScriptedLLM([
        tool_step('ask_user_question', {'questions': [{'question': 'Which approach?', 'header': 'Approach'}]}),
        text_step('done'),
    ])
    agent = _build_turn_agent(seeded, ws, llm, mode='edit')
    original_build = agent._build

    async def build_with_questions():
        await original_build()
        agent._agent = Agent(llm.model, capabilities=agent._capabilities,
                             toolsets=[build_ask_user_toolset()], deps_type=HarnessDeps,
                             output_type=[str, DeferredToolRequests])
    agent._build = build_with_questions
    manager = build_seeded_manager(seeded, tmp_path)
    monkeypatch.setenv('CAIRNLY_DATA_DIR', str(tmp_path / 'preferences'))
    agent._settings = RuntimeSettings(dev_mode=True)
    agent._composer_prefs = normalize_composer_preferences({'mode': 'edit', 'auto_mode': auto_mode})
    # The saved setting allows 10 s at least; the decision is what is under
    # test, not the wait, so the stored preferences read back a short one.
    monkeypatch.setattr(AutoModePreferencesStore, 'read', lambda _self: AutoModePreferences.model_construct(
        question_timeout_enabled=enabled, question_timeout_seconds=0.05,
    ))
    if goal_running:
        # Armed with no record: the loop after the turn has nothing to run.
        manager._armed_goals.add(seeded.chat_id)

        async def no_goal(_chat_id):
            return None
        monkeypatch.setattr(manager.goal_store, 'get', no_goal)
    agent._goal_running = lambda: seeded.chat_id in manager._armed_goals

    async def factory(chat_id):
        return agent
    manager._get_or_build_agent = factory
    requests = []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(seeded.chat_id, prompt='Complete the task'):
            if event.get('type') != 'approval_request':
                continue
            requests.append(event)
            call = event['tool_calls'][0]
            if 'question_timeout_at' not in call:
                resolve_approval(event['request_id'], ApprovalResponseMessage.model_validate({
                    'request_id': event['request_id'],
                    'answers': {call['tool_call_id']: {'answers': ['the reversible one']}},
                }))
    return requests, llm


async def test_a_goal_turn_times_a_question_out_without_auto_mode(seeded, tmp_path, monkeypatch):
    """A goal run is unattended whether or not Auto mode is on, so the
    question-timeout setting applies to its turns as well."""

    from tests.integration.llm_mock import tool_returns

    requests, llm = await _question_turn(
        seeded, tmp_path, monkeypatch, auto_mode=False, goal_running=True, enabled=True,
    )

    assert 'question_timeout_at' in requests[0]['tool_calls'][0]
    assert 'User is away pick wisely and complete the task' in str(tool_returns(llm.received[1]))


@pytest.mark.parametrize('auto_mode,goal_running,enabled', [
    (False, True, False),   # a goal run, with the setting off
    (False, False, True),   # the setting on, but neither Auto mode nor a goal
])
async def test_a_question_waits_unless_the_setting_applies(
    seeded, tmp_path, monkeypatch, auto_mode, goal_running, enabled,
):
    from tests.integration.llm_mock import tool_returns

    requests, llm = await _question_turn(
        seeded, tmp_path, monkeypatch, auto_mode=auto_mode, goal_running=goal_running, enabled=enabled,
    )

    assert 'question_timeout_at' not in requests[0]['tool_calls'][0]
    returned = str(tool_returns(llm.received[1]))
    assert 'the reversible one' in returned
    assert 'User is away' not in returned


async def test_the_agent_is_told_when_a_goal_runs_its_chat(seeded, tmp_path):
    """The SessionManager's agent reads the armed set when it asks, so a goal
    armed or paused after the agent was built still counts."""

    manager = build_seeded_manager(seeded, tmp_path)
    agent = await manager._get_or_build_agent(seeded.chat_id)

    assert agent._goal_running() is False
    manager._armed_goals.add(seeded.chat_id)
    assert agent._goal_running() is True
    manager._armed_goals.discard(seeded.chat_id)
    assert agent._goal_running() is False
