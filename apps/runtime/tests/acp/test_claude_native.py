"""Claude chats through the runtime and the real Agent SDK, against a stand-in ``claude`` CLI."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from local_runtime.acp import AcpHarnessConfig
from local_runtime.acp.context import render_handoff
from local_runtime.acp.library import AgentSetting
from local_runtime.acp.native import NativeLocation
from local_runtime.acp.native.agent_sdk.chat import policy_fields
from local_runtime.acp.native.claude.adapter import ClaudeAdapter, subscription_label
from local_runtime.acp.native.claude.options import claude_options
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.schemas.common import ComposerPreferences
from tests.acp.test_chat_flow import reply, run
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage

FAKE = Path(__file__).parent / "fixtures/claude_cli.py"

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="the stand-in CLI is a shell script"
)


@pytest.fixture
async def claude(world, monkeypatch, tmp_path):
    manager, create, workspace_id = world
    # The SDK runs ``cli_path`` itself, so the stand-in is an executable script.
    cli = tmp_path / "claude"
    cli.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{FAKE}" "$@"\n')
    cli.chmod(0o755)
    monkeypatch.setenv("CLAUDE_FAKE_HOME", str(tmp_path / "claude-home"))
    config = AcpHarnessConfig(name="Claude Agent", command=str(cli), inherit_all_env=True)
    monkeypatch.setattr(ClaudeAdapter, "locate", lambda self: NativeLocation(config=config))
    manager.harnesses.library.put("claude", AgentSetting(source="native", enabled=True))

    async def create_claude(**preferences):
        return await manager.chat_repository.create_chat(
            workspace_id=workspace_id,
            composer_preferences=ComposerPreferences(harness_id="claude", **preferences),
            user_id="user1",
        )

    return manager, create_claude, workspace_id


async def run_answering(manager, chat_id, text, decide):
    asked, events = [], []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(chat_id, prompt=text):
            events.append(event)
            if event["type"] == "approval_request":
                call = event["tool_calls"][0]
                asked.append(call)
                resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {"request_id": event["request_id"], **decide(call)}
                    ),
                )
    return asked, events


def committed(events):
    return next(event for event in events if event["type"] == "prompt_committed")["user_message_id"]


def test_claude_tools_read_as_cairnlys_policy_reads_them():
    assert policy_fields("Read", {"file_path": "a.py"}) == {
        "kind": "read",
        "locations": [{"path": "a.py"}],
    }
    assert policy_fields("Grep", {"pattern": "x"})["locations"] == [{"path": "."}]
    assert policy_fields("Bash", {"command": "ls"})["raw_input"] == {"command": "ls"}
    assert policy_fields("Edit", {"file_path": "b.py"})["kind"] == "edit"
    assert (
        subscription_label({"tokenSource": "claude.ai", "subscriptionType": "max"}) == "Claude Max"
    )
    assert subscription_label({"apiKeySource": "ANTHROPIC_API_KEY"}) == "API key"


@pytest.mark.asyncio
async def test_claude_is_offered_once_turned_on(world):
    manager, _, _ = world
    entries = {entry.id: entry for entry in manager.harnesses.entries()}
    assert entries["claude"].source == "native" and not entries["claude"].enabled
    assert entries["claude"].label == "Claude Agent"
    manager.harnesses.library.put("claude", AgentSetting(source="native", enabled=True))
    choice = next(c for c in manager.harnesses.list() if c.id == "claude")
    assert choice.history_modes == ["compact", "edit", "regenerate"]


@pytest.mark.asyncio
async def test_a_claude_turn_streams_and_persists(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run(manager, chat.chat_id, "hello")
    assert reply(events) == "Hi from Claude"
    usage = next(event for event in events if event["type"] == "context_usage")
    # The last request's prompt and reply, not the turn's total (1200).
    assert usage["context_tokens_estimate"] == 820 and usage["context_window"] == 200000
    # A turn of tool calls is still one context, not one per request.
    events = await run(manager, chat.chat_id, "tool list_skills {}")
    usage = next(event for event in events if event["type"] == "context_usage")
    assert usage["context_tokens_estimate"] == 820
    binding = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert binding["claude"]["session_id"]


def test_claudes_default_model_is_shown_as_the_model_it_is():
    models = [
        {
            "value": "default",
            "displayName": "Default (recommended)",
            "description": "Opus 5.5 · Best for everyday, complex tasks",
        },
        {"value": "opus", "displayName": "Opus 5.5", "description": "For complex work"},
        {"value": "haiku", "displayName": "Haiku 5.5", "description": "Fastest"},
    ]
    model = next(option for option in claude_options(models, {}) if option.id == "model")
    assert model.current_value == "default"
    assert [(choice.value, choice.name, choice.description) for choice in model.choices] == [
        ("default", "Opus 5.5", "Recommended · Best for everyday, complex tasks"),
        ("haiku", "Haiku 5.5", "Fastest"),
    ]


@pytest.mark.asyncio
async def test_guidance_tools_and_settings_go_in_at_launch(claude):
    manager, create, _ = claude
    chat = await create(harness_options={"model": "default", "effort": "low", "fast": True})
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    # Cairnly's guidance in Claude Code's own system prompt, Cairnly's tools in-process.
    assert report["appended"] is True and report["cairnly_server"] is True
    assert report["effort"] == "low"
    assert report["settings"] == {"showThinkingSummaries": True, "fastMode": True}
    # Thinking is asked for as summaries, so newer models stream it rather than omit it.
    assert report["thinking"] == ["adaptive", "summarized"]
    # A chat starts in Claude Code's own Auto mode, as a Cairnly chat starts in Cairnly's.
    assert report["model"] == "default" and report["mode"] == "auto"


@pytest.mark.asyncio
async def test_claude_calls_cairnlys_tools_in_process(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run(manager, chat.chat_id, "tool list_skills {}")
    card = next(event for event in events if event["type"] == "tool_call")
    result = next(event for event in events if event["type"] == "tool_result")
    assert card["name"] == "list_skills"
    assert result["output"] and reply(events).endswith(result["output"])


@pytest.mark.asyncio
async def test_a_command_allowed_for_the_chat_is_not_asked_again(claude):
    manager, create, _ = claude
    chat = await create()
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "bash git status",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": True, "persist": True}}},
    )
    assert asked[0]["persist_options"][0]["label"] == "git commands"
    # Asked as Cairnly's own execute is, with the command shown.
    assert (asked[0]["tool_name"], asked[0]["args"]) == ("execute", {"command": "git status"})
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "execute" and asked[0]["tool_call_id"] == card["call_id"]
    assert reply(events) == "decision: allow"
    asked, events = await run_answering(manager, chat.chat_id, "bash git log", lambda call: {})
    assert asked == [] and reply(events) == "decision: allow"
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "bash npm test",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": False}}},
    )
    assert reply(events) == "decision: deny"
    # A failed command reads as failed in Cairnly's execute view.
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["output"].startswith("Command failed (no exit code):")


@pytest.mark.asyncio
async def test_claudes_questions_are_asked_in_cairnlys_question_sheet(claude):
    manager, create, _ = claude
    chat = await create()
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "ask",
        lambda call: {"answers": {call["tool_call_id"]: {"answers": ["Blue"]}}},
    )
    assert asked[0]["tool_name"] == "ask_user_question"
    assert asked[0]["args"]["questions"][0]["options"] == ["Red", "Blue"]
    assert reply(events) == "picked: Blue"


@pytest.mark.asyncio
async def test_claudes_sub_agents_report_into_a_subagent_card(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run(manager, chat.chat_id, "task")
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "subagent"
    activity = [event for event in events if event["type"] == "sub_agent_event"]
    assert [event["kind"] for event in activity] == [
        "task_started",
        "tool_call_start",
        "tool_result",
        "text_delta",
        "text_delta",
        "task_completed",
    ]
    assert {event["parent_tool_call_id"] for event in activity} == {card["call_id"]}
    assert activity[1]["tool_name"] == "read_file"
    assert reply(events) == "The sub-agent says: # Cairnly Context"


@pytest.mark.asyncio
async def test_claudes_task_list_fills_cairnlys_todo_panel(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run(manager, chat.chat_id, "tasks")
    assert [event["name"] for event in events if event["type"] == "tool_call"] == [
        "add_todo",
        "add_todo",
        "update_todo_status",
        "load_skill",
    ]
    todos = [event for event in events if event["type"] == "todo_state"][-1]["todos"]
    assert [(todo["content"], todo["status"]) for todo in todos] == [
        ("Write tests", "in_progress"),
        ("Ship it", "pending"),
    ]
    # The list is the chat's: a later turn's change starts from it.
    events = await run(manager, chat.chat_id, "hello")
    assert not [event for event in events if event["type"] == "todo_state"]


@pytest.mark.asyncio
async def test_claudes_plan_goes_to_cairnlys_plan_card_until_accepted(claude):
    manager, create, _ = claude
    chat = await create(mode="plan")
    assert json.loads(reply(await run(manager, chat.chat_id, "settings")))["mode"] == "plan"
    asked, events = await run_answering(manager, chat.chat_id, "exit-plan", lambda call: {})
    # Shown for review, not asked: Claude stays in plan mode until the user accepts.
    assert asked == [] and reply(events) == "mode now plan"
    saved = next(event for event in events if event["type"] == "plan_saved")
    assert saved["plan_name"] == "Ship it" and saved["is_active"] is True
    assert "ExitPlanMode" not in [e.get("name") for e in events if e["type"] == "tool_call"]
    # Accepting the plan takes the chat out of Plan mode (as the plan route does).
    prefs = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["composer_preferences"]
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences={**prefs, "mode": "edit"}
    )
    assert json.loads(reply(await run(manager, chat.chat_id, "settings")))["mode"] == "auto"


@pytest.mark.asyncio
async def test_editing_or_retrying_forks_the_claude_session_back(claude):
    manager, create, workspace_id = claude
    chat = await create()
    assert reply(await run(manager, chat.chat_id, "alpha")) == "Echo: alpha"
    beta = committed(await run(manager, chat.chat_id, "beta"))
    edited = await run(manager, chat.chat_id, "history", mode="edit", parent_message_id=beta)
    assert json.loads(reply(edited)) == ["alpha"]
    retried = await run(
        manager, chat.chat_id, "", mode="regenerate", parent_message_id=committed(edited)
    )
    assert json.loads(reply(retried)) == ["alpha"]
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    records = _records_from_lines(lines, chat_id=chat.chat_id)
    assert [r.content for r in records if r.role == "user"] == ["alpha", "history"]


@pytest.mark.asyncio
async def test_a_later_process_resumes_the_chats_claude_session(claude):
    manager, create, _ = claude
    chat = await create()
    await run(manager, chat.chat_id, "alpha")
    first = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    await manager.chat_agents.close(chat.chat_id)
    assert json.loads(reply(await run(manager, chat.chat_id, "history"))) == ["alpha"]
    later = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert later["claude"]["session_id"] == first["claude"]["session_id"]


@pytest.mark.asyncio
async def test_stopping_a_claude_turn_interrupts_it(claude):
    manager, create, _ = claude
    chat = await create()
    events = []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            events.append(event)
            if event["type"] == "text_delta" and reply(events) == "waiting":
                await manager.chat_agents.get(chat.chat_id).request_stop(by_user=True)
    assert events[-1]["type"] == "done" and events[-1].get("finish_reason") == "user_stopped"


@pytest.mark.asyncio
async def test_settings_reports_how_claude_is_signed_in(claude, monkeypatch, tmp_path):
    manager, _, _ = claude
    ready = await manager.harnesses.check("claude", cwd=tmp_path)
    assert ready.ready and ready.agent_name == "Claude Agent (Claude Max)"
    assert (ready.account, ready.plan) == (None, "Claude Max")
    assert ready.agent_version == "9.9.9"
    monkeypatch.setenv("CLAUDE_FAKE_SIGNED_OUT", "1")
    signed_out = await manager.harnesses.check("claude", cwd=tmp_path)
    assert not signed_out.ready and signed_out.needs_sign_in
    assert signed_out.auth_methods[0].command.endswith(" auth login")


@pytest.mark.asyncio
async def test_a_newer_claude_code_reads_as_signed_in(claude, monkeypatch, tmp_path):
    manager, _, _ = claude
    # Newer versions report the account (email, plan) without a tokenSource.
    monkeypatch.setenv("CLAUDE_FAKE_NEW_ACCOUNT", "1")
    ready = await manager.harnesses.check("claude", cwd=tmp_path)
    assert ready.ready and ready.agent_name == "Claude Agent (Claude Max)"
    # Newer versions name the account: Settings says who it is signed in as.
    assert (ready.account, ready.plan) == ("user@example.com", "Claude Max")
    # Without `claude auth status` (older CLIs), the account itself says so.
    monkeypatch.setenv("CLAUDE_FAKE_NO_AUTH_STATUS", "1")
    assert (await manager.harnesses.check("claude", cwd=tmp_path)).ready


@pytest.mark.asyncio
async def test_a_stopped_claude_turn_resumes_in_its_session(claude):
    manager, create, _ = claude
    chat = await create()
    events = []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            events.append(event)
            if event["type"] == "text_delta" and reply(events) == "waiting":
                await manager.chat_agents.get(chat.chat_id).request_stop(by_user=True)
    stopped = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    resumed = await run(manager, chat.chat_id, "", mode="continue")
    assert "The user resumed the turn" in reply(resumed)
    later = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert later["claude"]["session_id"] == stopped["claude"]["session_id"]


async def steer(manager, chat_id, text):
    from cairnly_sdk.client.ws_protocol import PromptMessage

    return await manager.steering_queue.enqueue(
        PromptMessage(type="prompt", chat_id=chat_id, prompt=text), source="user"
    )


async def run_steering(manager, chat_id, prompt, cue, text):
    events = []
    async with asyncio.timeout(20):
        async for event in manager.run_prompt(chat_id, prompt=prompt):
            events.append(event)
            if event["type"] == "text_delta" and reply(events) == cue:
                await steer(manager, chat_id, text)
    return events


@pytest.mark.asyncio
async def test_a_message_steered_into_a_running_turn_reaches_claude(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run_steering(manager, chat.chat_id, "wait", "waiting", "hurry up")
    assert reply(events).endswith("steered: hurry up")
    applied = next(event for event in events if event["type"] == "steering_applied")
    assert applied["message"]["content"] == "hurry up"
    assert await manager.steering_queue.rows(chat.chat_id) == []


@pytest.mark.asyncio
async def test_a_message_steered_as_claude_finishes_is_answered_in_the_same_turn(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run_steering(manager, chat.chat_id, "steer-late", "finishing", "and this")
    # Claude Code answers it as a next response; the turn waits for that.
    assert reply(events).endswith("Echo: and this")
    assert [event["type"] for event in events].count("committed_message") == 1
    assert reply(await run(manager, chat.chat_id, "hello")) == "Hi from Claude"


@pytest.mark.asyncio
async def test_a_steer_moves_running_sub_agents_to_the_background(claude):
    manager, create, _ = claude
    chat = await create()
    events = await run_steering(manager, chat.chat_id, "slow-task", "delegated", "and hurry")
    # Taken at once, not after the sub-agent; the turn stays open for its answer.
    text = reply(events)
    assert text.index("steered: and hurry") < text.index("The sub-agent counted to three.")
    card = next(event for event in events if event["type"] == "tool_call")
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["call_id"] == card["call_id"] and result["output"] == "three"
    kinds = [event["kind"] for event in events if event["type"] == "sub_agent_event"]
    assert kinds[0] == "task_started" and kinds[-1] == "task_completed"
    assert [event["type"] for event in events].count("committed_message") == 1


def compaction_records(lines, chat_id):
    return [
        record
        for record in _records_from_lines(lines, chat_id=chat_id)
        if (record.metadata or {}).get("kind") == "compaction"
    ]


@pytest.mark.asyncio
async def test_cairnlys_compact_has_claude_compact_its_own_context(claude):
    manager, create, workspace_id = claude
    chat = await create()
    await run(manager, chat.chat_id, "hello")
    result = await manager.compact_chat(chat.chat_id)
    assert result["status"] == "completed"
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    [marker] = compaction_records(lines, chat.chat_id)
    assert marker.role == "system"
    assert (
        marker.metadata["summary"] == "Claude Agent compacted its context (12,000 tokens before)."
    )
    # The session goes on, compacted.
    assert reply(await run(manager, chat.chat_id, "hello")) == "Hi from Claude"


@pytest.mark.asyncio
async def test_a_compaction_claude_does_itself_is_marked_after_its_reply(claude):
    manager, create, workspace_id = claude
    chat = await create()
    events = await run(manager, chat.chat_id, "auto-compact")
    kinds = [event["type"] for event in events]
    assert kinds.index("compaction") > kinds.index("committed_message")
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    assert len(compaction_records(lines, chat.chat_id)) == 1


@pytest.mark.asyncio
async def test_a_plan_accepted_for_another_agent_goes_to_it_with_the_plan(claude):
    manager, create, workspace_id = claude
    chat = await create(mode="plan")
    _, events = await run_answering(manager, chat.chat_id, "exit-plan", lambda call: {})
    saved = next(event for event in events if event["type"] == "plan_saved")
    # The card knows who wrote it, live and after a reload.
    assert saved["harness_id"] == "claude"
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    records = _records_from_lines(lines, chat_id=chat.chat_id)
    plan = next(record for record in records if record.role == "plan")
    assert plan.metadata["harness_id"] == "claude"
    # The agent that takes over never saw the plan: its handover carries it.
    handoff = render_handoff(records)
    assert handoff is not None
    assert f"[Plan: {plan.metadata['name']}]\n{plan.content}" in handoff.text


@pytest.mark.asyncio
async def test_an_accepted_plan_goes_in_full_with_the_next_prompt_only(claude):
    manager, create, workspace_id = claude
    chat = await create(mode="plan")
    await run_answering(manager, chat.chat_id, "exit-plan", lambda call: {})
    meta = manager.chat_meta_store
    slug = meta.load(workspace_id=workspace_id, chat_id=chat.chat_id).active_plan
    meta.set_accepted_plan(workspace_id=workspace_id, chat_id=chat.chat_id, slug=slug)
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences=ComposerPreferences(harness_id="claude", mode="edit")
    )
    sent = json.loads(reply(await run(manager, chat.chat_id, "prompt-report")))
    assert "PLEASE IMPLEMENT THIS PLAN:\n# Ship it" in sent["prompt"]
    assert sent["prompt"].endswith("<user_request>\nprompt-report\n</user_request>")
    # The transcript keeps what was typed, and the next turn does not send it again.
    assert meta.load(workspace_id=workspace_id, chat_id=chat.chat_id).accepted_plan_slug is None
    again = json.loads(reply(await run(manager, chat.chat_id, "prompt-report")))
    assert "accepted_plan" not in again["prompt"]


@pytest.mark.asyncio
async def test_a_plan_written_to_a_plans_file_reaches_the_plan_card(claude):
    manager, create, _ = claude
    chat = await create(mode="plan")
    asked, events = await run_answering(manager, chat.chat_id, "exit-plan-file", lambda call: {})
    saved = next(event for event in events if event["type"] == "plan_saved")
    assert saved["plan_name"] == "Tidy up" and "1. Sort imports" in saved["content"]


@pytest.mark.asyncio
async def test_a_missing_claude_code_offers_its_installer(world, monkeypatch):
    from local_runtime.acp.native.locate import WINDOWS

    manager, _, _ = world
    monkeypatch.setattr(
        ClaudeAdapter, "locate", lambda self: NativeLocation(config=None, reason="not found")
    )
    manager.harnesses.library.put("claude", AgentSetting(source="native", enabled=True))
    entry = next(e for e in manager.harnesses.entries() if e.id == "claude")
    assert entry.status == "not_found"
    expected = ClaudeAdapter.install_commands["win32" if WINDOWS else "posix"]
    assert entry.install_command == expected


def test_a_cli_off_the_apps_path_is_found_where_installers_put_it(monkeypatch, tmp_path):
    import shutil

    from local_runtime.acp.native import locate

    # An app started from the Dock has no ~/.local/bin on its PATH.
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    monkeypatch.setattr(locate.Path, "home", lambda: tmp_path)
    assert locate.find_cli("codex") is None
    binary = tmp_path / ".local" / "bin" / ("codex.exe" if locate.WINDOWS else "codex")
    binary.parent.mkdir(parents=True)
    binary.write_text("#!/bin/sh\n")
    binary.chmod(0o755)
    assert locate.find_cli("codex") == binary


@pytest.mark.asyncio
async def test_a_live_chat_answers_a_new_model_pick_without_starting_claude(claude, monkeypatch):
    from local_runtime.acp.http_router import list_execution_harness_options

    manager, create, workspace_id = claude
    chat = await create()
    await run(manager, chat.chat_id, "hello")

    async def no_probe(*args, **kwargs):
        raise AssertionError("the live session knows Claude's models")

    monkeypatch.setattr(ClaudeAdapter, "probe_options", no_probe)
    options = await list_execution_harness_options(
        "claude",
        manager,
        workspace_id=workspace_id,
        chat_id=chat.chat_id,
        picks='{"model": "haiku"}',
    )
    assert {o.id: o.current_value for o in options}["model"] == "haiku"


@pytest.mark.asyncio
async def test_the_runtime_asks_enabled_agents_for_their_models_ahead_of_time(claude, tmp_path):
    manager, _, _ = claude
    adapter = manager.harnesses.native["claude"]
    await manager.harnesses.warm(cwd=tmp_path)
    started = []
    original = adapter._info.get

    async def counted(key, load, *, fresh=False):
        async def counting():
            started.append(key)
            return await load()

        return await original(key, counting, fresh=fresh)

    adapter._info.get = counted
    await manager.harnesses.probe_options("claude", cwd=tmp_path)
    assert started == []


@pytest.mark.asyncio
async def test_a_second_claude_runs_its_own_binary_beside_the_first(claude, tmp_path):
    from local_runtime.acp.agents_router import AgentInput, delete_agent, put_agent

    manager, create, _ = claude
    first = next(entry for entry in manager.harnesses.entries() if entry.id == "claude")
    binary = tmp_path / "claude-work"
    binary.write_text(f'#!/bin/sh\nexec "{first.command}" "$@"\n')
    binary.chmod(0o755)
    copy = await put_agent(
        "claude-work",
        AgentInput(source="native", agent_id="claude", label="Claude (work)", command=str(binary)),
        manager,
    )
    assert (copy.id, copy.agent_id, copy.status) == ("claude-work", "claude", "ready")
    assert copy.icon == first.icon and copy.command == str(binary)
    listed = {choice.id: choice.label for choice in manager.harnesses.list()}
    assert listed["claude"] == "Claude Agent" and listed["claude-work"] == "Claude (work)"
    # Its chats run through the copy's binary, in sessions of their own.
    chat = await create()
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences=ComposerPreferences(harness_id="claude-work")
    )
    assert reply(await run(manager, chat.chat_id, "hello")) == "Hi from Claude"
    stored = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert list(stored) == ["claude-work"]
    # Each added account has its own folder, so its sign-in stays apart.
    folder = manager.harnesses.library.account_dir("claude-work")
    assert copy.env["CLAUDE_CONFIG_DIR"] == str(folder) and folder.is_dir()
    config = manager.harnesses.native_config("claude-work", cwd=tmp_path)
    assert config.env["CLAUDE_CONFIG_DIR"] == str(folder)
    # The same binary works: only the account differs, and answers are not shared.
    second = await put_agent(
        "claude-two", AgentInput(source="native", agent_id="claude", label="Two"), manager
    )
    assert second.status == "ready" and second.command == first.command
    two = manager.harnesses.native_config("claude-two", cwd=tmp_path)
    assert two.answer_key != manager.harnesses.native_config("claude", cwd=tmp_path).answer_key
    # A typed sign-in reaches the account's folder, and a token can stand in for it.
    methods = {
        m.id: m for m in (await manager.harnesses.check("claude-two", cwd=tmp_path)).auth_methods
    }
    assert f"CLAUDE_CONFIG_DIR={two.env['CLAUDE_CONFIG_DIR']}" in methods["claude-login"].command
    assert methods["claude-token"].vars[0].name == "CLAUDE_CODE_OAUTH_TOKEN"
    # Removing an account removes its sign-in.
    await delete_agent("claude-two", manager)
    assert not manager.harnesses.library.account_dir("claude-two").exists()
    # A folder the user chose is used as it is, and stays when the account goes.
    mine = tmp_path / "my-claude"
    chosen = await put_agent(
        "claude-mine",
        AgentInput(source="native", agent_id="claude", env={"CLAUDE_CONFIG_DIR": str(mine)}),
        manager,
    )
    assert chosen.env["CLAUDE_CONFIG_DIR"] == str(mine) and mine.is_dir()
    await delete_agent("claude-mine", manager)
    assert mine.is_dir()
    # Cairnly's own agent can be pointed at a folder too, and goes back without one.
    own = await put_agent(
        "claude",
        AgentInput(source="native", enabled=True, env={"CLAUDE_CONFIG_DIR": str(mine)}),
        manager,
    )
    assert own.env["CLAUDE_CONFIG_DIR"] == str(mine)
    own = await put_agent("claude", AgentInput(source="native", enabled=True), manager)
    assert "CLAUDE_CONFIG_DIR" not in own.env
    with pytest.raises(HTTPException):
        await put_agent(
            "nobody-2", AgentInput(source="native", agent_id="nobody", command="x"), manager
        )
