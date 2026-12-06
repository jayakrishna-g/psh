"""Integration: permission rules block tools, and plan mode hides write tools."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = pytest.mark.permissions


async def test_denied_execute_command_does_not_run(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    (ws / ".cairnly").mkdir(parents=True)
    (ws / "target.txt").write_text("keep me")
    (ws / ".cairnly" / "permissions.json").write_text(
        json.dumps({"rules": [{"tool": "execute", "pattern": "rm *", "action": "deny"}]})
    )

    llm = ScriptedLLM(
        [
            tool_step("execute", {"command": "rm target.txt"}),
            text_step("could not delete"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="edit")

    async for _ in agent.run_turn(prompt="delete target.txt"):
        pass

    # The deny rule auto-rejects the command (no approval prompt) -> file survives.
    assert (ws / "target.txt").exists()
    assert (ws / "target.txt").read_text() == "keep me"


async def test_plan_mode_does_not_write_files(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()

    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "should_not_exist.txt", "content": "x"}),
            text_step("write tools are unavailable in plan mode"),
            text_step("ok"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, mode="plan")

    async for _ in agent.run_turn(prompt="write a file"):
        pass

    # Plan mode hides write -> the file must not be created.
    assert not (ws / "should_not_exist.txt").exists()
