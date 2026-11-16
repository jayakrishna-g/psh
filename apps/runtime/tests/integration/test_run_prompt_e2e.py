"""Integration: the socket-facing ``SessionManager.run_prompt`` path drives a
real turn through the single per-turn ChatStream and yields wire events."""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.lifecycle


async def test_run_prompt_streams_text_turn(seeded: SeededStore, tmp_path: Path) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM([text_step("prompt-path answer", chunks=3)])
    agent = _build_turn_agent(seeded, ws, llm)

    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    await manager.chat_agents.get_or_create(seeded.chat_id, lambda: _factory(seeded.chat_id))
    manager._get_or_build_agent = _factory

    events = [
        ev
        async for ev in manager.run_prompt(seeded.chat_id, prompt="hello via run_prompt")
    ]
    types = [e.get("type") for e in events]

    assert any(t == "text_delta" for t in types)
    assert types[-1] == "done"
    assert agent.state == ChatAgentState.IDLE


async def test_run_prompt_tool_turn_writes_file(seeded: SeededStore, tmp_path: Path) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "viaprompt.txt", "content": "ok"}),
            text_step("done writing"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm)

    manager = build_seeded_manager(seeded, tmp_path)

    async def _factory(chat_id: str):
        return agent

    await manager.chat_agents.get_or_create(seeded.chat_id, lambda: _factory(seeded.chat_id))
    manager._get_or_build_agent = _factory

    events = [
        ev async for ev in manager.run_prompt(seeded.chat_id, prompt="write a file")
    ]
    types = [e.get("type") for e in events]

    assert "tool_call" in types
    assert types[-1] == "done"
    assert (ws / "viaprompt.txt").read_text() == "ok"
