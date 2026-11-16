"""What happens to an approval nobody answers.

A user was asked to confirm a force push, stepped away, and came back to a run
that had given up and told them to run the command themselves. Saying "I
authorize it" then did nothing. This asks the question that was never asked:
once the turn is over, is the request still there to answer?
"""

from __future__ import annotations

import asyncio
import contextlib
from pathlib import Path

import pytest

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.approval


async def test_an_unanswered_approval_survives_the_turn(seeded: SeededStore, tmp_path: Path) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM([
        tool_step("write", {"path": "pending.txt", "content": "yes"}),
        text_step("written"),
    ])
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")
    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    await manager.chat_agents.get_or_create(seeded.chat_id, lambda: _factory(seeded.chat_id))
    manager._get_or_build_agent = _factory

    events: list[dict] = []
    request_id: str | None = None
    finished = False

    async def _consume() -> None:
        nonlocal request_id, finished
        async for ev in manager.run_prompt(seeded.chat_id, prompt="write pending.txt"):
            events.append(ev)
            if ev.get("type") == "approval_request" and request_id is None:
                request_id = ev["request_id"]
        finished = True

    # The user is away: the request is never resolved. The turn should wait,
    # not finish -- a turn that ended here would take the question with it.
    task = asyncio.create_task(_consume())
    for _ in range(300):
        if request_id is not None:
            break
        await asyncio.sleep(0.02)
    await asyncio.sleep(1.0)

    print(f"\n   EVENTS: {[e.get('type') for e in events]}")
    print(f"   REQUEST ID: {request_id}")
    print(f"   TURN FINISHED WITHOUT AN ANSWER: {finished}")
    print(f"   TOOL RAN: {(ws / 'pending.txt').exists()}")

    try:
        assert request_id, "the user was never shown an approval request"
        assert not finished, (
            "the turn ended while the question was unanswered -- the user has "
            "nothing left to approve when they come back"
        )
        assert not (ws / "pending.txt").exists(), "the write happened without approval"
    finally:
        await agent.close()
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task
