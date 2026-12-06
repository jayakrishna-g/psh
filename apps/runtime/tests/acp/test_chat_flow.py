"""Real ACP subprocesses through the runtime's ordinary chat stream and storage."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.schemas.common import ComposerPreferences
from tests.acp.conftest import AGENT
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage


def bound_session(chat, harness="qoder"):
    return chat.metadata["acp_sessions"][harness]["session_id"]


def reply(events):
    return "".join(event["text"] for event in events if event["type"] == "text_delta")


def reply_id(events):
    return next(e for e in events if e["type"] == "committed_message")["message"]["message_id"]


async def run(manager, chat_id, text, **kwargs):
    async with asyncio.timeout(15):
        return [event async for event in manager.run_prompt(chat_id, prompt=text, **kwargs)]


@pytest.mark.asyncio
async def test_external_harness_streams_and_persists_without_a_cairnly_model(world):
    manager, create, workspace_id = world
    chat = await create()
    events = await run(manager, chat.chat_id, "hello from runtime")
    assert [event["text"] for event in events if event["type"] == "text_delta"] == [
        "Echo: ",
        "hello from runtime",
    ]
    assert events[0]["type"] == "prompt_committed"
    assert events[-1]["type"] == "done"
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["content"] == "Echo: hello from runtime"
    assert committed["message"]["service_name"] == "qoder"
    records = await manager.chat_repository.get_ui_window(chat.chat_id, turns=10)
    from local_runtime.chat.http_router import _records_from_lines

    reloaded = _records_from_lines(records.lines, chat_id=chat.chat_id)
    assert [(record.role, record.content) for record in reloaded] == [
        ("user", "hello from runtime"),
        ("assistant", "Echo: hello from runtime"),
    ]
    assert manager.chat_agents.get(chat.chat_id).workspace_id == workspace_id
    assert manager.chat_agents.get(chat.chat_id)._agent is None


@pytest.mark.asyncio
async def test_opening_an_external_chat_starts_its_agent_not_the_native_mcp_pool(
    world, monkeypatch
):
    from unittest.mock import Mock

    from local_runtime.chat.http_router import get_chat

    manager, create, workspace_id = world
    chat = await create()
    warm = Mock()
    monkeypatch.setattr(manager, "warm_workspace_soon", warm)
    record = await get_chat(
        workspace_id=workspace_id,
        repo=manager.chat_repository,
        manager=manager,
        chat_id=chat.chat_id,
    )
    assert record.composer_preferences.harness_id == "qoder"
    warm.assert_not_called()
    # The agent starts while the user types, so the first turn does not wait for it.
    await asyncio.gather(*manager._warm_tasks)
    agent = manager.chat_agents.get(chat.chat_id)
    assert agent is not None and agent._connected()


@pytest.mark.asyncio
async def test_other_registered_harnesses_share_the_same_chat_runner(world):
    manager, create, _ = world
    chat = await create("example")
    events = await run(manager, chat.chat_id, "generic")
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["service_name"] == "example"
    assert committed["message"]["content"] == "Echo: generic"


@pytest.mark.asyncio
async def test_session_binding_survives_eviction_without_replaying_history_into_ui(world):
    manager, create, _ = world
    chat = await create()
    await run(manager, chat.chat_id, "first")
    binding = bound_session(await manager.store.get_chat_by_id(chat.chat_id))
    assert binding
    await run(manager, chat.chat_id, "second")
    assert bound_session(await manager.store.get_chat_by_id(chat.chat_id)) == binding
    await manager.chat_agents.close(chat.chat_id)
    events = await run(manager, chat.chat_id, "third")
    assert [event["text"] for event in events if event["type"] == "text_delta"] == [
        "Echo: ",
        "third",
    ]
    assert bound_session(await manager.store.get_chat_by_id(chat.chat_id)) == binding


@pytest.mark.asyncio
@pytest.mark.parametrize("approve", [True, False])
async def test_native_permission_options_round_trip_through_existing_approval_response(
    world, approve
):
    manager, create, _ = world
    chat = await create()
    # Reusing a connection must publish the later approval into the later turn's stream.
    await run(manager, chat.chat_id, "first")
    events = []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat.chat_id, prompt="permission"):
            events.append(event)
            if event["type"] == "approval_request":
                call_id = event["tool_calls"][0]["tool_call_id"]
                assert manager.chat_agents.get(chat.chat_id).state.value == "waiting_for_approval"
                assert resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {
                            "request_id": event["request_id"],
                            "decisions": {call_id: {"approved": approve, "persist": False}},
                        }
                    ),
                )
    text = "".join(event["text"] for event in events if event["type"] == "text_delta")
    assert json.loads(text)["outcome"] == {
        "outcome": "selected",
        "optionId": "opaque-allow-42" if approve else "opaque-deny-77",
    }
    assert events[-1]["type"] == "done"


@pytest.mark.asyncio
async def test_stop_persists_partial_output_and_next_turn_reuses_the_session(world):
    manager, create, _ = world
    chat = await create()
    events = []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            events.append(event)
            if event["type"] == "text_delta":
                assert await manager.request_stop(chat.chat_id)
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["content"] == "waiting"
    assert committed["message"]["finish_reason"] == "user_stopped"
    assert events[-1]["type"] == "done"
    resumed = await run(manager, chat.chat_id, "after stop")
    assert "".join(e["text"] for e in resumed if e["type"] == "text_delta") == "Echo: after stop"


@pytest.mark.asyncio
async def test_closing_a_backpressured_turn_does_not_leave_its_prompt_running(world):
    manager, create, _ = world
    chat = await create()
    agent = await manager._get_or_build_agent(chat.chat_id)
    await agent._ensure_built()
    stream = agent._stream_turn(prompt="flood", mode="append")
    assert (await anext(stream))["type"] == "prompt_committed"
    assert (await anext(stream))["type"] == "text_delta"
    async with asyncio.timeout(5):
        while not agent._events.full():
            await asyncio.sleep(0.01)
    closing = asyncio.create_task(stream.aclose())
    try:
        async with asyncio.timeout(8):
            await asyncio.shield(closing)
        assert not any(
            task.get_name() == f"acp-turn:{chat.chat_id}" and not task.done()
            for task in asyncio.all_tasks()
        )
        assert agent._events is None and agent._projection is None
    finally:
        closing.cancel()
        await asyncio.gather(closing, return_exceptions=True)


@pytest.mark.asyncio
async def test_duplicate_submission_does_not_call_the_harness_or_append_another_turn(world):
    manager, create, _ = world
    chat = await create()
    first = await run(
        manager,
        chat.chat_id,
        "once",
        submission_id="submission1",
        submission_payload_hash="payload1",
    )
    duplicate = await run(
        manager,
        chat.chat_id,
        "once",
        submission_id="submission1",
        submission_payload_hash="payload1",
    )
    assert any(e["type"] == "committed_message" for e in first)
    assert not any(e["type"] == "text_delta" for e in duplicate)
    assert duplicate[-1] == {"type": "done", "duplicate": True}


@pytest.mark.asyncio
async def test_a_chat_can_change_harness_and_hands_over_the_turns_it_missed(world):
    manager, create, _ = world
    chat = await create()
    await run(manager, chat.chat_id, "first")
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences=ComposerPreferences(harness_id="example")
    )
    # The test agent echoes what it was sent: the new session gets the earlier turns.
    events = await run(manager, chat.chat_id, "second")
    sent = reply(events)
    assert "<conversation_so_far>" in sent
    assert "[User]\nfirst" in sent and "[Assistant (qoder)]\nEcho: first" in sent
    assert sent.endswith("<user_request>\nsecond\n</user_request>")
    # The reply records what was handed over, for the chat's handoff row.
    _, workspace_id = await manager.store.get_chat_ownership(chat.chat_id)
    lines = await manager.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    from local_runtime.chat.history_records import _records_from_lines

    reply_record = _records_from_lines(lines, chat_id=chat.chat_id)[-1]
    handoff = {"messages": 2, "omitted": 0, "from": ["qoder"]}
    assert reply_record.metadata["execution"]["handoff"] == handoff
    # The row shows while the turn runs too, before the reply is saved.
    live = next(e for e in events if e.get("status") == "context_handed_over")
    assert live["handoff"] == handoff
    assert events.index(live) < next(i for i, e in enumerate(events) if e["type"] == "text_delta")
    # Its next turn needs no handover.
    assert reply(await run(manager, chat.chat_id, "third")) == "Echo: third"

    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences=ComposerPreferences(harness_id="qoder")
    )
    stored = await manager.store.get_chat_by_id(chat.chat_id)
    first_session = bound_session(stored)
    # Back in the first harness: its own session, told only what it missed.
    sent = reply(await run(manager, chat.chat_id, "fourth"))
    handed_over = sent.split("<conversation_so_far>", 1)[1]
    # (The other agent's echo quotes its own handover, so look at what comes first.)
    assert handed_over.split("\n\n[")[1].startswith("User]\nsecond")
    assert "[User]\nthird" in handed_over
    stored = await manager.store.get_chat_by_id(chat.chat_id)
    assert bound_session(stored) == first_session
    assert bound_session(stored, "example") != first_session


@pytest.mark.asyncio
async def test_a_native_turn_after_an_external_one_keeps_the_conversation(world):
    manager, create, _ = world
    chat = await create()
    await run(manager, chat.chat_id, "first")
    await manager.chat_repository.update_chat(
        chat.chat_id, composer_preferences=ComposerPreferences(harness_id="cairnly")
    )
    agent = await manager._get_or_build_agent(chat.chat_id)
    assert type(agent).__name__ == "ChatAgent"
    _, workspace_id = await manager.store.get_chat_ownership(chat.chat_id)
    history = await manager.message_store.read_agent_history(
        workspace_id=workspace_id, chat_id=chat.chat_id
    )
    # What the native model is sent: the external turn as an ordinary exchange.
    assert [(type(m).__name__, m.parts[-1].content) for m in history] == [
        ("ModelRequest", "first"),
        ("ModelResponse", "Echo: first"),
    ]


@pytest.mark.asyncio
async def test_stop_while_waiting_for_permission_cancels_the_approval(world):
    from local_runtime.harness.tools.approval import is_approval_pending

    manager, create, _ = world
    chat = await create()
    request_id = None
    events = []
    async with asyncio.timeout(10):
        async for event in manager.run_prompt(chat.chat_id, prompt="permission"):
            events.append(event)
            if event["type"] == "approval_request":
                request_id = event["request_id"]
                assert await manager.request_stop(chat.chat_id)
    assert request_id and not is_approval_pending(request_id)
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["finish_reason"] == "user_stopped"
    assert any(part["type"] == "tool-result" for part in committed["message"]["content_parts"])


@pytest.mark.asyncio
async def test_agent_exit_is_a_durable_failure_and_does_not_retry_the_prompt(world):
    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "exit")
    assert sum(event["type"] == "prompt_committed" for event in events) == 1
    assert any(event["type"] == "error" for event in events)
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["finish_reason"] == "error"
    assert events[-1]["type"] == "done"


@pytest.mark.asyncio
async def test_native_tool_updates_have_the_same_live_and_reloaded_content(world):
    from local_runtime.chat.http_router import _records_from_lines

    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "tool")
    tool = next(event for event in events if event["type"] == "tool_call")
    result = next(event for event in events if event["type"] == "tool_result")
    assert tool["call_id"] == result["call_id"]
    assert json.loads(tool["arguments"]) == {"path": "README.md"}
    assert json.loads(result["output"]) == {"text": "project contents"}
    live = next(event for event in events if event["type"] == "committed_message")["message"]
    window = await manager.chat_repository.get_ui_window(chat.chat_id, turns=10)
    restored = _records_from_lines(window.lines, chat_id=chat.chat_id)[-1]
    assert [part["type"] for part in live["content_parts"]] == ["tool-call", "tool-result", "text"]
    assert restored.content_parts == live["content_parts"]


@pytest.mark.asyncio
async def test_agent_token_limit_is_preserved_as_a_truncated_turn(world):
    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "truncated")
    live = next(event for event in events if event["type"] == "committed_message")["message"]
    assert live["finish_reason"] == "length"
    assert live["content"] == "partial"


@pytest.mark.asyncio
async def test_a_fork_starts_its_own_session_handed_the_conversation(world):
    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "original")
    parent_session = bound_session(await manager.chat_repository.get_chat(chat.chat_id))
    fork = await manager.chat_repository.fork_chat(chat.chat_id, reply_id(events))
    # An ACP agent cannot branch its session: the fork never shares the parent's.
    forked = reply(await run(manager, fork.chat_id, "next"))
    assert "<conversation_so_far>" in forked and "Echo: original" in forked
    assert bound_session(await manager.chat_repository.get_chat(fork.chat_id)) != parent_session
    parent = await manager.chat_repository.get_chat(chat.chat_id)
    assert bound_session(parent) == parent_session


@pytest.mark.asyncio
async def test_a_stopped_turn_resumes_in_the_agents_session(world):
    manager, create, _ = world
    chat = await create()
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat.chat_id, prompt="wait"):
            if event["type"] == "text_delta":
                assert await manager.request_stop(chat.chat_id)
    session = bound_session(await manager.chat_repository.get_chat(chat.chat_id))
    resumed = await run(manager, chat.chat_id, "", mode="continue")
    assert "The user resumed the turn" in reply(resumed)
    assert bound_session(await manager.chat_repository.get_chat(chat.chat_id)) == session


@pytest.mark.asyncio
async def test_external_chat_cannot_start_a_native_cairnly_goal_loop(world):
    manager, create, _ = world
    chat = await create()
    with pytest.raises(ValueError, match="not supported"):
        await manager.set_goal(chat.chat_id, "Finish this project")


@pytest.mark.asyncio
async def test_socket_prompt_admission_reaches_acp_and_replays_the_terminal_stream(world):
    from local_runtime.main import RuntimeSocketIOServer
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage, ResumeStreamMessage

    manager, create, _ = world
    chat = await create()
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(manager.session_factory)
    )
    server.manager = manager
    try:
        async with asyncio.timeout(15):
            ack = await server._submit_prompt(
                "client", PromptMessage(chat_id=chat.chat_id, prompt="from composer")
            )
            assert ack.accepted and ack.stream_id
            while chat.chat_id in server._active_chats:
                await asyncio.sleep(0.01)
        restored = await server._handle_resume_stream(
            "reconnected-client",
            ResumeStreamMessage(chat_id=chat.chat_id, stream_id=ack.stream_id, last_seq=0),
        )
        assert restored["status"] == "completed"
        assert "Echo: from composer" in json.dumps(restored)
    finally:
        await server.close()


@pytest.mark.asyncio
async def test_a_url_image_is_rejected_before_sdk_admission(world, monkeypatch):
    from local_runtime.main import RuntimeSocketIOServer
    from cairnly_sdk.client.socketio import CairnlySocketIOServer
    from cairnly_sdk.client.ws_protocol import PromptAck, PromptMessage

    manager, create, _ = world
    chat = await create()
    admissions = []

    async def admit(self, sid, message, *, sent_after_stop):
        admissions.append(message)
        return PromptAck(accepted=True, disposition="started", submission_id=message.submission_id)

    # The SDK's admission, which stores the stream or queues the prompt; Stop
    # ordering is read before it, on arrival.
    monkeypatch.setattr(CairnlySocketIOServer, "_submit_prompt_locked", admit)
    server = RuntimeSocketIOServer()
    server.manager = manager
    try:
        ack = await server._submit_prompt(
            "connection1",
            PromptMessage(
                chat_id=chat.chat_id, prompt="image", image_urls=["https://example.invalid/image.png"]
            ),
        )
    finally:
        await server.close()
    # Attachments go through Scratchpad, as for a native chat.
    assert not ack.accepted
    assert "scratchpad" in ack.error.lower()
    assert admissions == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mode", "refusal"),
    [
        ("edit", "not supported"),
        ("regenerate", "not supported"),
        ("compact", "not supported"),
        # Every agent resumes a stopped turn, but this one finished.
        ("continue", "can no longer be resumed"),
    ],
)
async def test_unsupported_history_operations_leave_the_external_transcript_unchanged(
    world, mode, refusal
):
    manager, create, _ = world
    chat = await create()
    await run(manager, chat.chat_id, "original")
    before = (await manager.chat_repository.get_ui_window(chat.chat_id, turns=10)).lines
    with pytest.raises(ValueError, match=refusal):
        await run(manager, chat.chat_id, "replacement", mode=mode, parent_message_id="not-used")
    after = (await manager.chat_repository.get_ui_window(chat.chat_id, turns=10)).lines
    assert before == after


@pytest.mark.asyncio
async def test_parallel_permission_requests_are_asked_one_at_a_time(world):
    manager, create, _ = world
    chat = await create()
    events = []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat.chat_id, prompt="parallel-permissions"):
            events.append(event)
            if event["type"] == "approval_request":
                assert len(event["tool_calls"]) == 1
                call_id = event["tool_calls"][0]["tool_call_id"]
                assert resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {
                            "request_id": event["request_id"],
                            "decisions": {call_id: {"approved": True, "persist": False}},
                        }
                    ),
                )
    assert sum(event["type"] == "approval_request" for event in events) == 2
    assert not any(event["type"] == "error" for event in events)
    text = "".join(event["text"] for event in events if event["type"] == "text_delta")
    assert sorted(json.loads(line)["outcome"]["optionId"] for line in text.split()) == [
        "allow-1",
        "allow-2",
    ]
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["message"]["finish_reason"] == "stop"


@pytest.mark.asyncio
async def test_non_interactive_chats_reject_permissions_without_cancelling_the_turn(world):
    manager, create, _ = world
    manager.settings.non_interactive = True
    chat = await create()
    events = await run(manager, chat.chat_id, "permission")
    assert not any(event["type"] == "approval_request" for event in events)
    text = "".join(event["text"] for event in events if event["type"] == "text_delta")
    assert json.loads(text)["outcome"] == {"outcome": "selected", "optionId": "opaque-deny-77"}


@pytest.mark.asyncio
async def test_an_agent_that_died_between_turns_is_restarted_for_the_next_prompt(world):
    import psutil

    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "pid")
    pid = int("".join(event["text"] for event in events if event["type"] == "text_delta"))
    binding = bound_session(await manager.store.get_chat_by_id(chat.chat_id))
    process = psutil.Process(pid)
    process.kill()
    process.wait(timeout=10)
    client = manager.chat_agents.get(chat.chat_id)._acp_client
    async with asyncio.timeout(10):
        while client.connected:
            await asyncio.sleep(0.01)
    events = await run(manager, chat.chat_id, "after crash")
    assert not any(event["type"] == "error" for event in events)
    assert "".join(e["text"] for e in events if e["type"] == "text_delta") == "Echo: after crash"
    assert bound_session(await manager.store.get_chat_by_id(chat.chat_id)) == binding


@pytest.mark.asyncio
async def test_session_binding_survives_a_relocated_agent_executable(world):
    from local_runtime.acp.registry import HarnessRegistry

    manager, create, _ = world
    chat = await create()
    await run(manager, chat.chat_id, "first")
    binding = bound_session(await manager.store.get_chat_by_id(chat.chat_id))
    await manager.chat_agents.close(chat.chat_id)
    # A reinstall or Node switch gives the same agent a different path.
    current = Path(sys.executable)
    relocated = next(
        path
        for path in sorted(current.parent.glob("python*"))
        if path.name != current.name and path.resolve() == current.resolve()
    )
    manager.harnesses = HarnessRegistry(
        {"qoder": AcpHarnessConfig(name="qoder", command=str(relocated), args=(str(AGENT),))}
    )
    events = await run(manager, chat.chat_id, "second")
    assert not any(event["type"] == "error" for event in events)
    assert "".join(e["text"] for e in events if e["type"] == "text_delta") == "Echo: second"
    assert bound_session(await manager.store.get_chat_by_id(chat.chat_id)) == binding


@pytest.mark.asyncio
async def test_the_chats_model_pick_is_applied_before_each_turn(world):
    manager, create, _ = world
    chat = await create()
    assert reply(await run(manager, chat.chat_id, "model")) == "fast"
    agent = manager.chat_agents.get(chat.chat_id)
    assert [(o.id, o.current_value, [c.value for c in o.choices]) for o in agent.options] == [
        ("model", "fast", ["fast", "deep"])
    ]
    # Picked mid-chat: the live session switches on the next turn.
    await manager.chat_repository.update_chat(
        chat.chat_id,
        composer_preferences=ComposerPreferences(
            harness_id="qoder", harness_options={"model": "deep"}
        ),
    )
    assert reply(await run(manager, chat.chat_id, "model")) == "deep"
    assert {o.id: o.current_value for o in agent.options}["model"] == "deep"
    # A reloaded session gets the pick again; a pick no longer offered is ignored.
    await manager.chat_agents.close(chat.chat_id)
    assert reply(await run(manager, chat.chat_id, "model")) == "deep"
    await manager.chat_repository.update_chat(
        chat.chat_id,
        composer_preferences=ComposerPreferences(
            harness_id="qoder", harness_options={"model": "gone"}
        ),
    )
    events = await run(manager, chat.chat_id, "model")
    assert not any(event["type"] == "error" for event in events)
    assert reply(events) == "deep"


@pytest.mark.asyncio
async def test_options_endpoint_probes_a_new_chat_and_reads_a_live_one(world):
    from local_runtime.acp.http_router import list_execution_harness_options

    manager, create, workspace_id = world
    probed = await list_execution_harness_options("qoder", manager, workspace_id=workspace_id)
    assert [(o.id, o.current_value) for o in probed] == [("model", "fast")]
    assert [c.group for c in probed[0].choices] == ["Standard", "Frontier"]
    # A new chat with no project yet still gets the agent's settings, and what
    # the agent offers after the chat's picks: effort comes with the reasoning model.
    picked = await list_execution_harness_options("qoder", manager, picks='{"model": "deep"}')
    assert [(o.id, o.current_value) for o in picked] == [
        ("reasoning_effort", "high"),
        ("model", "deep"),
    ]
    chat = await create()
    await manager.chat_repository.update_chat(
        chat.chat_id,
        composer_preferences=ComposerPreferences(
            harness_id="qoder", harness_options={"model": "deep"}
        ),
    )
    await run(manager, chat.chat_id, "hi")
    live = await list_execution_harness_options(
        "qoder", manager, workspace_id=workspace_id, chat_id=chat.chat_id, picks='{"model": "deep"}'
    )
    assert {o.id: o.current_value for o in live} == {"reasoning_effort": "high", "model": "deep"}


@pytest.mark.asyncio
async def test_agent_plans_and_context_usage_reach_the_chat_stream(world):
    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "plan-and-usage")
    todos = next(event for event in events if event["type"] == "todo_state")["todos"]
    assert [(todo["content"], todo["status"]) for todo in todos] == [
        ("Read", "completed"),
        ("Write", "in_progress"),
    ]
    usage = next(event for event in events if event["type"] == "context_usage")
    assert (usage["context_tokens_estimate"], usage["context_window"]) == (1200, 200000)


@pytest.mark.asyncio
async def test_agents_call_cairnly_tools_through_the_chats_grant(served_bridge, tmp_path):
    manager, create, _ = served_bridge
    for folder, name in ((".cairnly", "release-notes"), (".agents", "shared-skill")):
        skill = tmp_path / "project" / folder / "skills" / name
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: Use for {name}.\n---\nSteps.\n"
        )
    chat = await create()
    report = json.loads(reply(await run(manager, chat.chat_id, "cairnly-tools")))
    # The test agent advertises no HTTP MCP, so it gets the stdio relay.
    assert report["transport"] == "stdio"
    assert {"list_skills", "load_skill", "search_transcript", "read_transcript"} <= set(
        report["tools"]
    )
    assert "release-notes" in report["skills"]
    # The tools reach the same skills the listing names: not the `.agents` ones.
    assert "shared-skill" not in report["skills"]
    # The guidance arrives once per session, wrapped around the user's words.
    sent = reply(await run(manager, chat.chat_id, "echo me"))
    assert sent == "Echo: echo me"
    # A token the runtime did not mint reaches nothing.
    assert reply(await run(manager, chat.chat_id, "cairnly-tools-forged")).startswith("denied")


@pytest.mark.asyncio
async def test_the_first_prompt_of_a_session_carries_cairnlys_guidance(served_bridge, tmp_path):
    manager, create, _ = served_bridge
    for folder, name in ((".cairnly", "release-notes"), (".agents", "shared-skill")):
        skill = tmp_path / "project" / folder / "skills" / name
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: Use for {name}.\n---\nSteps.\n"
        )
    chat = await create()
    sent = reply(await run(manager, chat.chat_id, "hello"))
    assert sent.startswith("Echo: <cairnly_instructions>\nYou are running inside Cairnly")
    assert sent.endswith("<user_request>\nhello\n</user_request>")
    # Cairnly's own skills (built-in and `.cairnly`), named with the server their
    # tools are on; `.agents` skills are the agent's to find.
    assert '"cairnly" MCP server\'s `load_skill` tool' in sent
    assert "- release-notes: Use for release-notes." in sent
    assert "- artifact-base:" in sent
    assert "shared-skill" not in sent
    # A slash command goes to the agent as typed.
    assert reply(await run(manager, chat.chat_id, "/compact now")) == "Echo: /compact now"


@pytest.mark.asyncio
async def test_permission_prompts_for_cairnlys_display_tools_are_answered_without_asking(world):
    manager, create, _ = world
    chat = await create()
    events = await run(manager, chat.chat_id, "quiet-permission")
    assert not any(event["type"] == "approval_request" for event in events)
    assert json.loads(reply(events))["outcome"] == {"outcome": "selected", "optionId": "once"}


async def answer_questions(manager, chat_id, prompt, answer):
    """Run a turn, answering the question sheet with ``answer`` (None dismisses it)."""
    events = []
    async with asyncio.timeout(30):
        async for event in manager.run_prompt(chat_id, prompt=prompt):
            events.append(event)
            if event["type"] == "approval_request":
                call = event["tool_calls"][0]
                events.append({"type": "asked", "call": call})
                assert manager.chat_agents.get(chat_id).state.value == "waiting_for_approval"
                decision = {"cancelled": True} if answer is None else {"answers": answer}
                assert resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {
                            "request_id": event["request_id"],
                            "answers": {call["tool_call_id"]: decision},
                        }
                    ),
                )
    return events


@pytest.mark.asyncio
async def test_an_agents_own_question_is_asked_in_cairnlys_question_sheet(world):
    manager, create, _ = world
    chat = await create()
    events = await answer_questions(manager, chat.chat_id, "ask-form", ["SQLite"])
    asked = next(event["call"] for event in events if event["type"] == "asked")
    assert asked["tool_name"] == "ask_user_question"
    assert asked["args"]["questions"] == [
        {"question": "Which database?", "options": ["Postgres", "SQLite"]}
    ]
    assert json.loads(reply(events)) == {"action": "accept", "content": {"question_0": "lite"}}
    # An answer of the user's own goes to the form's "Other" box.
    events = await answer_questions(manager, chat.chat_id, "ask-form", ["DuckDB"])
    assert json.loads(reply(events))["content"] == {"question_0_custom": "DuckDB"}
    # Dismissing the sheet cancels the form.
    events = await answer_questions(manager, chat.chat_id, "ask-form", None)
    assert json.loads(reply(events)) == {"action": "cancel"}


@pytest.mark.asyncio
async def test_a_non_interactive_chat_declines_an_agents_question(world):
    manager, create, _ = world
    manager.settings.non_interactive = True
    chat = await create()
    events = await run(manager, chat.chat_id, "ask-form")
    assert not any(event["type"] == "approval_request" for event in events)
    assert json.loads(reply(events)) == {"action": "decline"}


@pytest.mark.asyncio
async def test_agents_ask_the_user_through_cairnlys_question_tool(served_bridge):
    manager, create, _ = served_bridge
    chat = await create()
    events = await answer_questions(manager, chat.chat_id, "cairnly-ask", ["Yes"])
    asked = next(event["call"] for event in events if event["type"] == "asked")
    assert asked["tool_name"] == "ask_user_question"
    assert asked["args"]["questions"][0]["question"] == "Ship it?"
    # The agent gets the answers as the tool's result, one per question.
    assert reply(events) == "Yes"
    events = await answer_questions(manager, chat.chat_id, "cairnly-ask", None)
    assert "dismissed" in reply(events)


@pytest.mark.asyncio
async def test_a_cairnly_call_is_recorded_as_served_however_the_agent_reports_it(
    served_bridge, tmp_path
):
    manager, create, _ = served_bridge
    skill = tmp_path / "project" / ".cairnly" / "skills" / "release-notes"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: release-notes\ndescription: Use for notes.\n---\nWrite the notes.\n"
    )
    chat = await create()
    events = await run(manager, chat.chat_id, "cairnly-oddly-reported")
    # The card first shows the agent's name, then the served call once linked.
    call = [event for event in events if event["type"] == "tool_call"][-1]
    result = [event for event in events if event["type"] == "tool_result"][-1]
    assert call["name"] == "load_skill"
    assert json.loads(call["arguments"]) == {"skill_name": "release-notes"}
    assert "Write the notes." in result["output"] and "summary" not in result["output"]


@pytest.mark.asyncio
async def test_an_agent_with_http_mcp_reaches_cairnlys_tools_over_http(served_bridge):
    manager, create, _ = served_bridge
    config = manager.harnesses._configs["qoder"]
    manager.harnesses._configs["qoder"] = config.model_copy(
        update={"env": {"ACP_TEST_MCP_HTTP": "1"}}
    )
    chat = await create()
    report = json.loads(reply(await run(manager, chat.chat_id, "cairnly-tools")))
    assert report["transport"] == "http" and "list_skills" in report["tools"]


@pytest.mark.asyncio
async def test_the_agents_own_commands_are_listed_for_the_composer(world):
    from local_runtime.acp.http_router import list_execution_harness_commands

    manager, create, workspace_id = world
    probed = await list_execution_harness_commands("qoder", manager, workspace_id=workspace_id)
    assert [(c.name, c.hint) for c in probed] == [("review", "[target]"), ("init", None)]
    chat = await create()
    await run(manager, chat.chat_id, "hi")
    live = await list_execution_harness_commands("qoder", manager, chat_id=chat.chat_id)
    assert [c.name for c in live] == ["review", "init"]


@pytest.mark.asyncio
async def test_an_agent_can_search_turns_it_was_not_handed(served_bridge):
    manager, create, _ = served_bridge
    chat = await create()
    await run(manager, chat.chat_id, "the codeword is PELICAN-42")
    request = {"tool": "search_transcript", "arguments": {"query": "PELICAN-42"}}
    found = reply(await run(manager, chat.chat_id, "cairnly-call " + json.dumps(request)))
    assert "PELICAN-42" in found


@pytest.mark.asyncio
async def test_scratchpad_attachments_reach_the_agent_as_saved_files(world):
    import re

    from local_runtime.scratchpad.schema import ScratchRefInput, ScratchType

    manager, create, workspace_id = world
    chat = await create()

    async def chunks():
        yield b"evidence text"

    draft = await manager.scratchpad.create_draft(workspace_id, draft_id="draft_acpattachment01")
    item = await manager.scratchpad.stage_local(
        workspace_id,
        draft.draft_id,
        upload_id="upload_acpattachment01",
        scratch_type=ScratchType.FILE,
        display_name="evidence.txt",
        media_type="text/plain",
        chunks=chunks(),
    )
    events = await run(
        manager,
        chat.chat_id,
        f"Summarise {item.token}",
        scratch_draft_id=draft.draft_id,
        scratch_refs=[ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=item.ref_id)],
    )
    sent = reply(events)
    # Named where the user put it, then where the agent can read it.
    assert "Summarise [evidence.txt]" in sent
    saved = re.search(r'"evidence.txt" \(text/plain\) is saved at: (\S+)', sent)
    assert saved and Path(saved.group(1)).read_bytes() == b"evidence text"
    # The chat shows the attachment on the user's message, as for a native turn.
    committed = next(event for event in events if event["type"] == "prompt_committed")
    assert committed["user_content_parts"][0]["display_name"] == "evidence.txt"


def test_each_native_adapter_lists_what_its_chats_can_do():
    from local_runtime.acp.native import ADAPTERS

    for adapter in ADAPTERS:
        chat = adapter(data_dir=None).chat_agent_class()
        expected = {*chat.history_modes, *(["compact"] if chat.compacts else [])}
        assert set(adapter.history_modes) == expected, adapter.id
