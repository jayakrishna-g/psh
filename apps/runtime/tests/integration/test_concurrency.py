"""Integration: two chats run full turns concurrently and persist independently."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel

from tests.integration.conftest import SeededStore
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


async def test_two_chats_run_turns_concurrently(
    seeded: SeededStore, tmp_path: Path
) -> None:
    await _seed_chat(seeded, "chat2")
    ws1 = tmp_path / "ws1r"
    ws1.mkdir()
    ws2 = tmp_path / "ws2r"
    ws2.mkdir()

    llm1 = ScriptedLLM(
        [tool_step("write", {"path": "one.txt", "content": "from chat1"}), text_step("done1")]
    )
    llm2 = ScriptedLLM(
        [tool_step("write", {"path": "two.txt", "content": "from chat2"}), text_step("done2")]
    )
    agent1 = _build_turn_agent(seeded, ws1, llm1, chat_id="chat1")
    agent2 = _build_turn_agent(seeded, ws2, llm2, chat_id="chat2")

    async def _run(agent, prompt: str) -> list[dict]:
        return [ev async for ev in agent.run_turn(prompt=prompt)]

    ev1, ev2 = await asyncio.gather(
        _run(agent1, "do one"), _run(agent2, "do two")
    )

    assert [e.get("type") for e in ev1][-1] == "done"
    assert [e.get("type") for e in ev2][-1] == "done"
    assert (ws1 / "one.txt").read_text() == "from chat1"
    assert (ws2 / "two.txt").read_text() == "from chat2"
    assert agent1.state == ChatAgentState.IDLE
    assert agent2.state == ChatAgentState.IDLE

    # Each chat's history is persisted independently (no cross-talk).
    ui1 = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id="chat1"
    )
    ui2 = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id="chat2"
    )
    text1 = " ".join(str(line) for line in ui1)
    text2 = " ".join(str(line) for line in ui2)
    assert "do one" in text1
    assert "done1" in text1
    assert "do one" not in text2
    assert "done1" not in text2
    assert "do two" in text2
    assert "done2" in text2
    assert "do two" not in text1
    assert "done2" not in text1

    # Verify the durable boundary itself: each chat owns a separate, valid
    # JSONL transcript rather than sharing only an in-memory projection.
    transcript1 = segment_path(seeded.data_root, seeded.workspace_id, "chat1", 0)
    transcript2 = segment_path(seeded.data_root, seeded.workspace_id, "chat2", 0)
    assert transcript1 != transcript2
    lines1 = [json.loads(line) for line in transcript1.read_text().splitlines()]
    lines2 = [json.loads(line) for line in transcript2.read_text().splitlines()]
    assert [line["id"] for line in lines1] == [line["id"] for line in ui1]
    assert [line["id"] for line in lines2] == [line["id"] for line in ui2]
