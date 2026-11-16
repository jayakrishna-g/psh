"""Integration: user stops a turn midway, then sends another message — the LLM
on the next turn must see the (persisted) interrupted assistant response.

Drives the REAL run_turn pipeline. Turn 1's scripted model streams a partial
answer then hangs; request_stop cancels it; the runtime persists the partial as
a user_stopped assistant message. Turn 2 loads that partial off disk and sends
it to the model.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import (
    ScriptedLLM,
    assistant_texts,
    text_step,
    user_prompts,
)
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.lifecycle


@pytest.mark.parametrize("chunk_delay", [0, 0.03], ids=["normal-stream", "paced-stream"])
async def test_stop_midway_then_resume_llm_sees_interrupted_response(
    seeded: SeededStore, tmp_path: Path, chunk_delay: float,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    interrupted = "the assistant was interrupted right here"
    llm = ScriptedLLM(
        [
            text_step(interrupted, chunks=4, block=True),  # turn 1: stream then hang
            text_step("second answer"),  # turn 2
        ]
    )
    if chunk_delay:
        original_stream = llm._stream

        async def paced_stream(messages, info):
            async for chunk in original_stream(messages, info):
                yield chunk
                await asyncio.sleep(chunk_delay)

        llm._stream = paced_stream
    agent = _build_turn_agent(seeded, ws, llm)

    # ── Turn 1: start streaming, then stop midway ──
    events1: list[dict] = []
    partial_ready = asyncio.Event()
    observed_text = ""

    async def _consume_turn1() -> None:
        nonlocal observed_text
        async for ev in agent.run_turn(prompt="first question"):
            events1.append(ev)
            if ev.get("type") == "text_delta":
                observed_text += str(ev.get("text") or "")
                if interrupted in observed_text:
                    partial_ready.set()

    task = asyncio.create_task(_consume_turn1())
    try:
        # Stop after the scripted partial arrived, while its model still waits
        # for completion. The first delta does not mean all four chunks arrived.
        await asyncio.wait_for(partial_ready.wait(), timeout=3)
        assert observed_text == interrupted
        assert not task.done()
        assert await agent.request_stop() is True
        await asyncio.wait_for(task, timeout=10.0)
    finally:
        if not task.done():
            await agent.request_stop()
            await asyncio.wait_for(task, timeout=10.0)

    assert events1[-1]["type"] == "done"
    assert agent.state == ChatAgentState.IDLE

    # The partial response was persisted (user_stopped).
    ui = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    assert interrupted in " ".join(str(line) for line in ui)

    # ── Turn 2: the LLM must see the interrupted assistant response ──
    async for _ in agent.run_turn(prompt="second question"):
        pass

    seen = llm.received[-1]  # the message array sent on turn 2
    first, note, second = user_prompts(seen)
    assert (first, second) == ("first question", "second question")
    # ...and is told, just before the new prompt, that the user stopped it.
    assert note.startswith('<runtime_context kind="lifecycle" version="1">')
    assert '<info event="turn_stopped">' in note
    assert any(interrupted in text for text in assistant_texts(seen)), (
        f"turn-2 LLM did not see the interrupted response; saw {assistant_texts(seen)}"
    )
