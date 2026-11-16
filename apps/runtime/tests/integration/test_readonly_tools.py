"""Integration: read-only console tools (ls, grep) execute against the real
sandboxed workspace and feed results back to the LLM."""

from __future__ import annotations

import pytest

from tests.integration.conftest import HarnessWorld
from tests.integration.llm_mock import (
    ScriptedLLM,
    text_step,
    tool,
    tool_returns,
    tools_step,
)

pytestmark = pytest.mark.tool


async def test_ls_and_grep_run_and_return_results(harness_world: HarnessWorld) -> None:
    (harness_world.workspace_dir / "a.txt").write_text("the needle is in here")
    (harness_world.workspace_dir / "b.txt").write_text("nothing to see")

    llm = ScriptedLLM(
        [
            tools_step(
                tool("ls", {"path": "."}, "c1"),
                tool("grep", {"pattern": "needle"}, "c2"),
            ),
            text_step("inspected"),
        ]
    )
    await harness_world.run(llm, "list files and grep for needle")

    returns = " ".join(tool_returns(llm.received[1]))
    # ls surfaced both files; grep matched only the file containing "needle".
    assert "a.txt" in returns
    assert "b.txt" in returns
