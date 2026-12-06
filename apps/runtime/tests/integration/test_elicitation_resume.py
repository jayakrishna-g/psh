from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.tools._elicitation import elicit
from local_runtime.persistence.chat.history_codec import load_for_ui
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart, ToolReturnPart
from pydantic_ai.models.test import TestModel
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse
from cairnly_sdk.mcp import elicitation as sdk_elicitation

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent, _compact_on_next_request


async def _install_eliciting_tool(agent: ChatAgent, llm: ScriptedLLM) -> None:
    await agent._ensure_built()
    real_agent = Agent(
        llm.model,
        capabilities=agent._capabilities,
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )

    @real_agent.tool_plain
    async def choose_date() -> str:
        response = await elicit(
            server_alias="calendar",
            message="Which date?",
            requested_schema={
                "type": "object",
                "properties": {"date": {"type": "string"}},
                "required": ["date"],
            },
        )
        if response is None:
            return "no date"
        return str((response.content or {}).get("date") or "no date")

    agent._agent = real_agent


@pytest.mark.parametrize("wakeup,compacts", [(False, False), (True, False), (False, True)])
async def test_elicitation_response_replays_durable_user_turn_after_restart(
    seeded: SeededStore,
    tmp_path: Path,
    wakeup: bool,
    compacts: bool,
) -> None:
    """With ``compacts`` the replay is over its context window. Having no new
    prompt, it compacts inside its first model request, which keeps the
    replayed user request in the run."""
    ws = tmp_path / "wsroot"
    ws.mkdir()
    # First process reaches elicitation. The restarted process replays the same
    # tool call, consumes the preapproved response, then completes normally.
    llm = ScriptedLLM(
        [
            tool_step("choose_date", {}),
            tool_step("choose_date", {}),
            text_step("Scheduled for the selected date"),
        ]
    )
    agent1 = _build_turn_agent(seeded, ws, llm)
    agent2 = _build_turn_agent(seeded, ws, llm, subagent_model=TestModel() if compacts else None)
    if compacts:
        _compact_on_next_request(agent2)
    await _install_eliciting_tool(agent1, llm)
    await _install_eliciting_tool(agent2, llm)
    manager = build_seeded_manager(seeded, tmp_path)
    await manager.chat_agents.get_or_create(
        seeded.chat_id,
        lambda: asyncio.sleep(0, result=agent1),
    )
    agents = iter([agent1, agent2])

    async def _factory(chat_id: str):
        return next(agents)

    manager._get_or_build_agent = _factory
    captured: dict = {}
    user_message_id = ""
    elicitation_reached = asyncio.Event()

    async def _consume_until_restart() -> None:
        nonlocal user_message_id
        async for event in manager.run_prompt(
            seeded.chat_id,
            prompt='<runtime_context kind="steering_wakeup"><resume>Process task update</resume></runtime_context>' if wakeup else "Schedule the meeting",
            runtime_event={"kind": "steering_wakeup", "audience": "model", "event_id": "wake-test", "summary": "Process task update"} if wakeup else None,
        ):
            if event.get("type") == "prompt_committed":
                user_message_id = str(event["user_message_id"])
            if event.get("type") == "elicitation_request":
                captured.update(event)
                elicitation_reached.set()

    consumer = asyncio.create_task(_consume_until_restart())
    try:
        await asyncio.wait_for(elicitation_reached.wait(), timeout=10)
        assert captured
        assert user_message_id

        # Manual Runtime shutdown must not persist this as a stopped turn; the
        # SQLite checkpoint remains the continuation boundary for the new
        # process. close_all then hard-cancels the old in-memory coroutine.
        assert await manager.drain_active_turns(
            preserve_chat_ids={seeded.chat_id}
        ) == 0
        assert not consumer.done()
    finally:
        consumer.cancel()
        with suppress(asyncio.CancelledError):
            await consumer

    # Process-local futures disappear on restart; only JSONL + SQLite remain.
    sdk_elicitation._GLOBAL_HANDLERS.clear()
    assert manager.holding_new_turns
    manager = build_seeded_manager(seeded, tmp_path)
    manager._get_or_build_agent = _factory
    assert not manager.holding_new_turns
    request = ElicitationRequest.model_validate(captured)
    response = ElicitationResponse(
        elicitation_id=request.elicitation_id,
        action="accept",
        content={"date": "2026-09-02"},
    )
    events = [
        event
        async for event in manager.resume_pending_elicitation(
            seeded.chat_id,
            request,
            response,
            user_message_id=user_message_id,
        )
    ]

    assert events[-1]["type"] == "done"
    records = load_for_ui(
        await seeded.message_store.read_ui_history(
            workspace_id=seeded.workspace_id,
            chat_id=seeded.chat_id,
        ),
        chat_id=seeded.chat_id,
    )
    assert [record["content"] for record in records if record["role"] == "user"] == (["Schedule the meeting"] if not wakeup else [])
    assert "Scheduled for the selected date" in records[-1]["content"]
    assert llm.steps_taken == 3
    if compacts:
        lines = await seeded.message_store.read_ui_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        )
        # Elicitation replay makes two model requests. The first compacts;
        # the second sends the history that compaction produced.
        assert sum(line.get("kind") == "compaction" for line in lines) == 1
        assert [event["reason"] for event in events if event["type"] == "compaction_started"] == [
            "capability_pre_request",
        ]
        history = await seeded.message_store.read_agent_history(
            workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
        )
        parts = [part for message in history for part in message.parts]
        calls = [part.tool_call_id for part in parts if isinstance(part, ToolCallPart)]
        assert calls and calls == [
            part.tool_call_id for part in parts if isinstance(part, ToolReturnPart)
        ]
        assert "Schedule the meeting" in repr(history)
        assert "Scheduled for the selected date" in repr(history)
