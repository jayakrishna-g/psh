"""Integration: a scripted LLM emits tool calls; the REAL harness console
toolset executes them against a sandboxed workspace (dangerous-edit mode, no
approval round-trip). Asserts files actually change on disk + tool results are
fed back to the model."""

from __future__ import annotations

import pytest

from tests.integration.conftest import HarnessWorld
from tests.integration.llm_mock import (
    ScriptedLLM,
    text_step,
    tool,
    tool_returns,
    tool_step,
    tools_step,
)

pytestmark = pytest.mark.tool


async def test_write_file_creates_file(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "out.txt", "content": "hello world"}),
            text_step("wrote it"),
        ]
    )
    result = await harness_world.run(llm, "create out.txt with hello world")

    assert (harness_world.workspace_dir / "out.txt").read_text() == "hello world"
    assert "wrote it" in str(result.output)
    assert llm.steps_taken == 2  # tool step + final text step


async def test_edit_file_replaces_string(harness_world: HarnessWorld) -> None:
    (harness_world.workspace_dir / "f.txt").write_text("alpha beta gamma")
    llm = ScriptedLLM(
        [
            tool_step(
                "edit",
                {"path": "f.txt", "old_string": "beta", "new_string": "BETA"},
            ),
            text_step("edited"),
        ]
    )
    await harness_world.run(llm, "replace beta with BETA")

    assert (harness_world.workspace_dir / "f.txt").read_text() == "alpha BETA gamma"


async def test_execute_runs_command_in_workspace(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM(
        [
            tool_step("execute", {"command": "echo made-by-execute > result.txt"}),
            text_step("ran"),
        ]
    )
    await harness_world.run(llm, "run the echo command")

    out = harness_world.workspace_dir / "result.txt"
    assert out.exists()
    assert "made-by-execute" in out.read_text()


async def test_read_file_feeds_content_back_to_llm(harness_world: HarnessWorld) -> None:
    (harness_world.workspace_dir / "r.txt").write_text("secret readable content")
    llm = ScriptedLLM(
        [
            tool_step("read", {"path": "r.txt"}),
            text_step("read complete"),
        ]
    )
    await harness_world.run(llm, "read r.txt")

    # The file content is returned to the model as the tool result on step 2.
    returns = " ".join(tool_returns(llm.received[1]))
    assert "secret readable content" in returns


async def test_multiple_tool_calls_in_one_step(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM(
        [
            tools_step(
                tool("write", {"path": "a.txt", "content": "AAA"}, "c1"),
                tool("write", {"path": "b.txt", "content": "BBB"}, "c2"),
            ),
            text_step("both written"),
        ]
    )
    await harness_world.run(llm, "write a and b")

    assert (harness_world.workspace_dir / "a.txt").read_text() == "AAA"
    assert (harness_world.workspace_dir / "b.txt").read_text() == "BBB"


async def test_sequential_tool_calls_across_steps(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "seq.txt", "content": "v1"}, "c1"),
            tool_step(
                "edit",
                {"path": "seq.txt", "old_string": "v1", "new_string": "v2"},
                "c2",
            ),
            text_step("done"),
        ]
    )
    await harness_world.run(llm, "write then edit seq.txt")

    assert (harness_world.workspace_dir / "seq.txt").read_text() == "v2"
    assert llm.steps_taken == 3
