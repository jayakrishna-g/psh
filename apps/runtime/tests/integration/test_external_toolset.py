"""Integration: the LLM can call a tool from an external toolset (the shape MCP
servers use — a ``FunctionToolset`` handed to the Agent alongside the console
tools), and the result is fed back."""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.toolsets import FunctionToolset

from tests.integration.llm_mock import ScriptedLLM, text_step, tool_returns, tool_step

pytestmark = pytest.mark.tool


async def test_llm_calls_external_toolset_tool(workspace_dir: Path) -> None:
    calls: list[str] = []

    external = FunctionToolset()

    @external.tool_plain
    def lookup(query: str) -> str:
        calls.append(query)
        return f"external-answer:{query}"

    llm = ScriptedLLM(
        [
            tool_step("lookup", {"query": "weather"}),
            text_step("got the answer"),
        ]
    )
    capabilities, _ = build_capabilities("dangerous-edit", workspace_root=workspace_dir)
    agent = Agent(
        llm.model,
        capabilities=capabilities,
        toolsets=[external],
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )

    result = await agent.run(
        "look up the weather", deps=HarnessDeps(backend=build_backend(workspace_dir))
    )

    assert calls == ["weather"]  # external tool actually executed
    assert "external-answer:weather" in " ".join(tool_returns(llm.received[1]))
    assert "got the answer" in str(result.output)
