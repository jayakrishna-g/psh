"""Tests for ToolErrorShield — uncaught tool exceptions become model-readable results."""

from __future__ import annotations

from local_runtime.harness.capabilities.core.capability import ToolErrorShield
from pydantic_ai import Agent
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset


async def test_uncaught_exception_is_returned_as_string_result() -> None:
    """A tool that raises ``NotImplementedError`` (or any other random error)
    must not abort the run — the shield catches it and feeds back a tool
    result the model can read."""
    toolset = FunctionToolset()

    @toolset.tool_plain
    def flaky_tool() -> str:
        raise NotImplementedError("Non-relative patterns are unsupported")

    agent = Agent(
        TestModel(),
        toolsets=[toolset],
        capabilities=[ToolErrorShield()],
        retries=0,  # tools and output alike
    )
    result = await agent.run("call flaky_tool")
    msgs = result.all_messages()
    # Find the tool-return part carrying the shield's fallback content.
    tool_results = [
        part
        for msg in msgs
        for part in getattr(msg, "parts", [])
        if getattr(part, "part_kind", None) == "tool-return"
    ]
    assert tool_results, "shield should inject a tool-return result"
    text = str(tool_results[0].content)
    assert "flaky_tool" in text
    assert "NotImplementedError" in text
    assert "Non-relative patterns" in text


async def test_approval_required_is_NOT_swallowed() -> None:
    """``ApprovalRequired`` is a control-flow signal — the shield must not
    convert it to a text result. Pydantic-ai routes it to DeferredToolRequests."""
    toolset = FunctionToolset()

    @toolset.tool_plain(requires_approval=True)
    def needs_approval() -> str:
        return "ran"

    from pydantic_ai import DeferredToolRequests

    agent = Agent(
        TestModel(),
        toolsets=[toolset],
        capabilities=[ToolErrorShield()],
        output_type=[str, DeferredToolRequests],
        retries=0,
    )
    result = await agent.run("call needs_approval")
    # Output should be a DeferredToolRequests — the approval path still works.
    assert isinstance(result.output, DeferredToolRequests)
    assert len(result.output.approvals) == 1
