"""Integration: concurrent run_prompt streams keep per-turn events isolated."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.persistence.sql.models import ChatModel

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.concurrency


async def _seed_chat(seeded: SeededStore, chat_id: str) -> None:
    async with seeded.session_factory() as session:
        session.add(
            ChatModel(
                id=chat_id,
                user_id="user1",
                workspace_id=seeded.workspace_id,
                title="T",
            )
        )
        await session.commit()
    await seeded.message_store.init_chat(
        workspace_id=seeded.workspace_id, chat_id=chat_id
    )
    seeded.meta_store.init_chat(workspace_id=seeded.workspace_id, chat_id=chat_id)


async def test_concurrent_plan_saved_events_do_not_cross_streams(
    seeded: SeededStore, tmp_path: Path
) -> None:
    await _seed_chat(seeded, "chat2")
    ws1 = tmp_path / "ws1"
    ws2 = tmp_path / "ws2"
    ws1.mkdir()
    ws2.mkdir()

    agent1 = _build_turn_agent(
        seeded,
        ws1,
        ScriptedLLM(
            [
                tool_step(
                    "write_plan",
                    {"name": "Plan One", "content": "content unique to chat one"},
                    call_id="p1",
                ),
                text_step("ready one", chunks=2),
            ]
        ),
        mode="plan",
        chat_id="chat1",
    )
    agent2 = _build_turn_agent(
        seeded,
        ws2,
        ScriptedLLM(
            [
                tool_step(
                    "write_plan",
                    {"name": "Plan Two", "content": "content unique to chat two"},
                    call_id="p2",
                ),
                text_step("ready two", chunks=2),
            ]
        ),
        mode="plan",
        chat_id="chat2",
    )

    manager = build_seeded_manager(seeded, tmp_path)
    agents: dict[str, ChatAgent] = {"chat1": agent1, "chat2": agent2}

    async def _factory(chat_id: str) -> ChatAgent:
        return agents[chat_id]

    manager._get_or_build_agent = _factory

    async def _collect(chat_id: str, prompt: str) -> list[dict]:
        return [ev async for ev in manager.run_prompt(chat_id, prompt=prompt)]

    events1, events2 = await asyncio.gather(
        _collect("chat1", "draft plan one"),
        _collect("chat2", "draft plan two"),
    )

    plan1 = [e for e in events1 if e.get("type") == "plan_saved"]
    plan2 = [e for e in events2 if e.get("type") == "plan_saved"]
    assert len(plan1) == 1
    assert len(plan2) == 1
    assert "content unique to chat one" in plan1[0]["content"]
    assert "content unique to chat two" not in plan1[0]["content"]
    assert "content unique to chat two" in plan2[0]["content"]
    assert "content unique to chat one" not in plan2[0]["content"]

    meta1 = seeded.meta_store.load(workspace_id=seeded.workspace_id, chat_id="chat1")
    meta2 = seeded.meta_store.load(workspace_id=seeded.workspace_id, chat_id="chat2")
    assert meta1.pending_plan_slug == "plan_one"
    assert meta2.pending_plan_slug == "plan_two"
