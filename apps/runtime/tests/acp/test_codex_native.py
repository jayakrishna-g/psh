"""Codex chats through the runtime, against a stand-in ``codex app-server``."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.acp.library import AgentSetting
from local_runtime.acp.native import NativeLocation
from local_runtime.acp.native.codex.adapter import CodexAdapter
from local_runtime.acp.native.codex.projection import diff_sides, shell_command
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.schemas.common import ComposerPreferences
from tests.acp.test_chat_flow import reply, run
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage

FAKE = Path(__file__).parent / "fixtures/codex_app_server.py"


@pytest.fixture
async def codex(world, monkeypatch, tmp_path):
    manager, create, workspace_id = world
    config = AcpHarnessConfig(
        name="Codex",
        command=sys.executable,
        args=(str(FAKE), "app-server"),
        env={"CODEX_FAKE_HOME": str(tmp_path / "codex-home")},
        inherit_all_env=True,
    )
    monkeypatch.setattr(CodexAdapter, "locate", lambda self: NativeLocation(config=config))
    manager.harnesses.library.put("codex", AgentSetting(source="native", enabled=True))

    async def create_codex(**preferences):
        return await create_with(manager, workspace_id, **preferences)

    return manager, create_codex, workspace_id


async def create_with(manager, workspace_id, **preferences):
    return await manager.chat_repository.create_chat(
        workspace_id=workspace_id,
        composer_preferences=ComposerPreferences(harness_id="codex", **preferences),
        user_id="user1",
    )


async def run_answering(manager, chat_id, text, decide):
    """A turn whose approvals ``decide`` answers; the requests it saw and its events."""
    asked, events = [], []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat_id, prompt=text):
            events.append(event)
            if event["type"] == "approval_request":
                call = event["tool_calls"][0]
                asked.append(call)
                response = decide(call)
                resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {"request_id": event["request_id"], **response}
                    ),
                )
    return asked, events


def test_commands_and_diffs_read_as_cairnly_tools():
    assert shell_command("/bin/zsh -lc 'ls | head -3'") == "ls | head -3"
    assert shell_command("git status") == "git status"
    assert diff_sides("@@ -1,2 +1,2 @@\n keep\n-old\n+new\n") == ("keep\nold", "keep\nnew")
    assert diff_sides("plain text") is None


@pytest.mark.asyncio
async def test_codex_is_offered_once_turned_on(world, monkeypatch):
    manager, _, _ = world
    entries = {entry.id: entry for entry in manager.harnesses.entries()}
    # Off until the user turns it on, and not offered in the composer meanwhile.
    assert entries["codex"].source == "native" and not entries["codex"].enabled
    assert "codex" not in {choice.id for choice in manager.harnesses.list()}
    manager.harnesses.library.put("codex", AgentSetting(source="native", enabled=True))
    monkeypatch.setattr(
        CodexAdapter,
        "locate",
        lambda self: NativeLocation(config=None, reason="Codex was not found"),
    )
    choice = next(c for c in manager.harnesses.list() if c.id == "codex")
    assert not choice.available and choice.reason == "Codex was not found"
    # Edits and retries are offered for Codex, and for no ACP agent.
    assert choice.history_modes == ["compact", "edit", "regenerate"]
    assert next(c for c in manager.harnesses.list() if c.id == "qoder").history_modes == []


@pytest.mark.asyncio
async def test_a_codex_turn_streams_and_persists(codex):
    manager, create, _ = codex
    chat = await create()
    events = await run(manager, chat.chat_id, "hello")
    assert reply(events) == "Hi from Codex"
    assert events[-1]["type"] == "done"
    stored = await manager.chat_repository.get_chat(chat.chat_id)
    binding = stored.metadata["acp_sessions"]["codex"]
    assert binding["session_id"] and binding["setup"]


@pytest.mark.asyncio
async def test_cairnlys_guidance_and_tools_reach_codex_when_the_thread_starts(codex):
    manager, create, _ = codex
    chat = await create()
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    # Developer instructions and dynamic tools, not text pasted into the prompt.
    assert report["instructions"] is True
    assert {"list_skills", "ask_user_question", "subagent", "search_transcript"} <= set(
        report["tools"]
    )
    assert report["turn"] == {
        "model": "gpt-fast",
        "effort": "low",
        "approvalPolicy": "on-request",
        # A chat starts in Codex's auto reviewer, as a Cairnly chat starts in Auto.
        "approvalsReviewer": "auto_review",
        "sandboxPolicy": {"type": "workspaceWrite"},
        "serviceTierForTurn": "default",
    }
    # Its reasoning in full, as T3 Code asks.
    assert report["summary"] == "detailed"
    echoed = reply(await run(manager, chat.chat_id, "plain words"))
    assert echoed == "Echo: plain words"


@pytest.mark.asyncio
async def test_codex_calls_cairnlys_tools_in_process(codex):
    manager, create, _ = codex
    chat = await create()
    events = await run(manager, chat.chat_id, "tool list_skills {}")
    card = next(event for event in events if event["type"] == "tool_call")
    result = next(event for event in events if event["type"] == "tool_result")
    assert card["name"] == "list_skills"
    assert result["output"] and reply(events) == result["output"]


@pytest.mark.asyncio
async def test_a_command_allowed_for_the_chat_is_not_asked_again(codex):
    manager, create, _ = codex
    chat = await create()
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "run git status",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": True, "persist": True}}},
    )
    assert asked[0]["persist_options"][0]["label"] == "git commands"
    # Asked as Cairnly's own execute is: the command, and why Codex wants it.
    assert (asked[0]["tool_name"], asked[0]["args"]) == ("execute", {"command": "git status"})
    assert asked[0]["reason"] == "Checks the tree"
    assert reply(events) == "decision: accept"
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "execute" and json.loads(card["arguments"])["command"] == "git status"
    assert asked[0]["tool_call_id"] == card["call_id"]
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["output"] == "Command succeeded (exit code 0):\nran\n"
    asked, events = await run_answering(manager, chat.chat_id, "run git log", lambda call: {})
    assert asked == [] and reply(events) == "decision: accept"
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "run npm test",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": False}}},
    )
    assert reply(events) == "decision: decline"
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["output"].startswith("Command failed (no exit code):")


@pytest.mark.asyncio
async def test_a_file_change_is_asked_and_drawn_as_its_diff(codex):
    manager, create, _ = codex
    chat = await create()
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "edit src/app.py",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": True}}},
    )
    assert asked and reply(events) == "decision: accept"
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "edit_file"
    # The sheet shows the diff the card draws.
    assert (asked[0]["tool_name"], asked[0]["args"]) == ("edit_file", json.loads(card["arguments"]))
    assert json.loads(card["arguments"]) == {
        "path": "src/app.py",
        "old_string": "old line",
        "new_string": "new line",
    }


@pytest.mark.asyncio
async def test_codex_questions_are_asked_in_cairnlys_question_sheet(codex):
    manager, create, _ = codex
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
async def test_codex_plans_and_usage_reach_the_chat(codex):
    manager, create, _ = codex
    chat = await create()
    events = await run(manager, chat.chat_id, "plan")
    todos = next(event for event in events if event["type"] == "todo_state")["todos"]
    assert [(todo["content"], todo["status"]) for todo in todos] == [
        ("Read", "completed"),
        ("Write", "in_progress"),
    ]
    usage = next(event for event in events if event["type"] == "context_usage")
    assert usage["context_tokens_estimate"] == 1200 and usage["context_window"] == 200000


@pytest.mark.asyncio
async def test_codex_settings_follow_the_chats_picks_and_plan_mode(codex):
    from local_runtime.acp.http_router import list_execution_harness_options

    manager, create, workspace_id = codex
    offered = await list_execution_harness_options("codex", manager, workspace_id=workspace_id)
    assert [option.id for option in offered] == ["mode", "model", "reasoning_effort", "fast"]
    fast = offered[3]
    assert (fast.name, fast.type, fast.current_value) == ("Fast mode", "boolean", False)
    assert [choice.value for choice in offered[1].choices] == ["gpt-fast", "gpt-deep"]
    deep = await list_execution_harness_options(
        "codex", manager, workspace_id=workspace_id, picks=json.dumps({"model": "gpt-deep"})
    )
    assert [choice.value for choice in deep[2].choices] == ["high"]
    # A model without a faster tier offers no switch.
    assert "fast" not in {option.id for option in deep}
    # Cairnly's Plan mode is Codex's read-only plan mode.
    chat = await create(mode="plan", harness_options={"model": "gpt-deep"})
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    assert report["turn"]["model"] == "gpt-deep" and report["turn"]["effort"] == "high"
    assert report["turn"]["sandboxPolicy"] == {"type": "readOnly"}


@pytest.mark.asyncio
async def test_a_later_process_resumes_the_chats_codex_thread(codex):
    manager, create, _ = codex
    chat = await create()
    await run(manager, chat.chat_id, "hello")
    first = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]["codex"]
    await manager.chat_agents.close(chat.chat_id)
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    later = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]["codex"]
    assert later["session_id"] == first["session_id"] and report["resumed"] == 1


@pytest.mark.asyncio
async def test_stopping_a_codex_turn_interrupts_it(codex):
    manager, create, _ = codex
    chat = await create()
    events = []

    async def consume():
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            events.append(event)
            if event["type"] == "text_delta" and reply(events) == "waiting":
                await manager.chat_agents.get(chat.chat_id).request_stop(by_user=True)

    async with asyncio.timeout(15):
        await consume()
    assert events[-1]["type"] == "done" and events[-1].get("finish_reason") == "user_stopped"


@pytest.mark.asyncio
async def test_settings_signs_codex_in_with_a_chatgpt_code(codex, monkeypatch, tmp_path):
    manager, _, _ = codex
    ready = await manager.harnesses.check("codex", cwd=tmp_path)
    assert ready.ready and ready.agent_version == "9.9.9"
    assert ready.account == "a@b.c"
    # The account's own limits, for the Settings row.
    assert [(limit.name, limit.used_percent) for limit in ready.usage] == [
        ("5-hour limit", 20.0),
        ("Weekly limit", 55.0),
    ]
    monkeypatch.setenv("CODEX_FAKE_SIGNED_OUT", "1")
    signed_out = await manager.harnesses.check("codex", cwd=tmp_path)
    assert not signed_out.ready and signed_out.needs_sign_in
    methods = {method.id: method for method in signed_out.auth_methods}
    assert methods["codex-login"].type == "terminal"
    assert methods["codex-login"].command.endswith(" login")
    # In Settings: a code to enter at ChatGPT, finished in the background.
    started = await manager.harnesses.check("codex", cwd=tmp_path, sign_in_with="chatgpt-device")
    assert started.sign_in_prompt.url == "https://auth.example/device"
    assert started.sign_in_prompt.code == "ABCD-1234"
    async with asyncio.timeout(5):
        while not (await manager.harnesses.check("codex", cwd=tmp_path)).ready:
            await asyncio.sleep(0.1)


@pytest.mark.asyncio
async def test_fast_mode_runs_the_turn_on_the_faster_tier(codex):
    manager, create, _ = codex
    chat = await create(harness_options={"fast": True})
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    assert report["turn"]["serviceTierForTurn"] == "priority"


@pytest.mark.asyncio
async def test_codexs_own_sub_agents_report_into_a_subagent_card(codex):
    manager, create, _ = codex
    chat = await create()
    events = await run(manager, chat.chat_id, "spawn")
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "subagent"
    assert json.loads(card["arguments"])["description"] == "first heading"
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
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["output"] == "# Cairnly Context"
    # The child's turn does not end the chat's.
    assert reply(events) == "The sub-agent reported: # Cairnly Context"


def committed(events):
    return next(event for event in events if event["type"] == "prompt_committed")["user_message_id"]


@pytest.mark.asyncio
async def test_editing_or_retrying_forks_the_codex_thread_back(codex):
    manager, create, workspace_id = codex
    chat = await create()
    assert reply(await run(manager, chat.chat_id, "alpha")) == "Echo: alpha"
    beta = committed(await run(manager, chat.chat_id, "beta"))
    # Editing "beta" forks the thread after "alpha": Codex no longer has "beta".
    edited = await run(manager, chat.chat_id, "history", mode="edit", parent_message_id=beta)
    assert json.loads(reply(edited)) == ["alpha"]
    binding = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    first_fork = binding["codex"]["session_id"]
    # Retrying it forks again from the same point.
    retried = await run(
        manager, chat.chat_id, None, mode="regenerate", parent_message_id=committed(edited)
    )
    assert json.loads(reply(retried)) == ["alpha"]
    binding = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert binding["codex"]["session_id"] != first_fork
    # The transcript matches: alpha, then the retried turn.
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    records = _records_from_lines(lines, chat_id=chat.chat_id)
    assert [r.content for r in records if r.role == "user"] == ["alpha", "history"]


@pytest.mark.asyncio
async def test_editing_the_first_message_starts_a_new_thread(codex):
    manager, create, _ = codex
    chat = await create()
    first = committed(await run(manager, chat.chat_id, "alpha"))
    edited = await run(manager, chat.chat_id, "history", mode="edit", parent_message_id=first)
    assert json.loads(reply(edited)) == []


async def steer(manager, chat_id, text):
    from cairnly_sdk.client.ws_protocol import PromptMessage

    return await manager.steering_queue.enqueue(
        PromptMessage(type="prompt", chat_id=chat_id, prompt=text), source="user"
    )


@pytest.mark.asyncio
async def test_a_message_steered_into_a_running_turn_reaches_codex(codex):
    manager, create, workspace_id = codex
    chat = await create()
    events = []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            events.append(event)
            if event["type"] == "text_delta" and reply(events) == "waiting":
                await steer(manager, chat.chat_id, "hurry up")
    assert reply(events) == "waiting\n\nsteered: hurry up"
    applied = next(event for event in events if event["type"] == "steering_applied")
    assert applied["message"]["content"] == "hurry up"
    # Saved where it arrived, and no longer queued.
    assert await manager.steering_queue.rows(chat.chat_id) == []
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    found = await manager.message_store.find_steering_event_ids(
        workspace_id=workspace_id, chat_id=chat.chat_id, wanted={applied["message"]["message_id"]}
    )
    assert found == {applied["message"]["message_id"]} and lines


@pytest.mark.asyncio
async def test_a_message_steered_between_turns_goes_with_the_next_one(codex):
    manager, create, _ = codex
    chat = await create()
    await run(manager, chat.chat_id, "hello")
    await steer(manager, chat.chat_id, "and also this")
    events = await run(manager, chat.chat_id, "note")
    assert reply(events) == "Echo: note\n\nand also this"
    assert await manager.steering_queue.rows(chat.chat_id) == []


@pytest.mark.asyncio
async def test_a_stopped_codex_turn_resumes_in_its_thread(codex):
    manager, create, _ = codex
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
    assert later["codex"]["session_id"] == stopped["codex"]["session_id"]


@pytest.mark.asyncio
async def test_codexs_plan_goes_to_cairnlys_plan_card(codex):
    manager, create, _ = codex
    chat = await create(mode="plan")
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    assert report["collaborationMode"]["mode"] == "plan"
    events = await run(manager, chat.chat_id, "propose")
    saved = next(event for event in events if event["type"] == "plan_saved")
    assert saved["plan_name"] == "Ship it" and "1. Write" in saved["content"]
    # Out of Plan mode, Codex's own Plan mode ends with it.
    prefs = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["composer_preferences"]
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences={**prefs, "mode": "edit"}
    )
    assert reply(await run(manager, chat.chat_id, "propose")) == "not planning (default)"


@pytest.mark.asyncio
async def test_cairnlys_compact_has_codex_compact_its_thread(codex):
    manager, create, workspace_id = codex
    chat = await create()
    await run(manager, chat.chat_id, "hello")
    result = await manager.compact_chat(chat.chat_id)
    assert result["status"] == "completed"
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    records = _records_from_lines(lines, chat_id=chat.chat_id)
    marker = next(r for r in records if (r.metadata or {}).get("kind") == "compaction")
    assert marker.metadata["summary"] == "Codex compacted its context."
    assert reply(await run(manager, chat.chat_id, "hello")).startswith("Hi")


def test_a_compound_codex_command_is_described_by_what_it_does():
    from local_runtime.acp.native.codex.projection import command_view

    item = {
        "command": "/bin/zsh -lc 'ls src && cat a.py && rg foo src'",
        "cwd": "/w",
        "commandActions": [
            {"type": "listFiles", "path": "src"},
            {"type": "read", "name": "a.py", "path": "/w/a.py"},
            {"type": "search", "query": "foo", "path": "src"},
        ],
    }
    name, args = command_view(item)
    assert name == "execute"
    assert args["description"] == "List src, read a.py, search 'foo' in src"
    # A command Codex could not read has no description, only itself.
    plain = command_view({"command": "make", "commandActions": [{"type": "unknown"}]})
    assert plain == ("execute", {"command": "make"})
