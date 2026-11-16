"""Where a request's context goes: conversation, instructions and tools by source."""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.chat.context_breakdown import describe_chat_context
from local_runtime.harness.capabilities.memory.capability import MemoryCapability
from local_runtime.harness.capabilities.runtime_mcp.capability import RuntimeDefaultMCPCapability
from local_runtime.harness.context_manager import DurableContextManagerCapability
from local_runtime.harness.context_tokens import (
    ContextTokenLedger,
    count_runtime_context_tokens,
    estimate_text_tokens,
)
from local_runtime.memory import MarkdownMemoryStore, ScopedMemoryRepository
from local_runtime.skills.toolset import build_skills_toolset
from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset

AGENT_INSTRUCTIONS = "You are a careful coding agent for this project. " * 40
MR_HUB_GUIDANCE = "Use the merge request tools to review and comment on changes. " * 20


def _skills_dir(tmp_path: Path) -> Path:
    skill = tmp_path / "skills" / "release-notes"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: release-notes\ndescription: Write release notes from merged changes.\n---\n\n"
        "Collect the merged changes and group them by area.\n"
    )
    return skill.parent


def _mr_hub() -> RuntimeDefaultMCPCapability:
    tools = FunctionToolset[None](id="mr_hub_tools")

    @tools.tool_plain
    def mr_hub__list_mrs(project: str) -> str:
        """List open merge requests."""
        return ""

    @tools.tool_plain
    def mr_hub__comment(mr: int, body: str) -> str:
        """Comment on a merge request."""
        return ""

    return RuntimeDefaultMCPCapability(server_id="mr_hub", toolset=tools, instructions=MR_HUB_GUIDANCE)


def _workspace_mcp() -> FunctionToolset[None]:
    # An mcp.json server's tools reach the agent as ``mcp__<server>__<tool>``.
    tools = FunctionToolset[None]()

    @tools.tool_plain
    def mcp__docs__search(query: str) -> str:
        """Search the documentation."""
        return ""

    return tools


@pytest.mark.asyncio
async def test_each_source_of_a_request_is_measured_on_its_own(tmp_path: Path) -> None:
    context = DurableContextManagerCapability(
        summarization_model=TestModel(), max_tokens=1_000_000, token_counter=count_runtime_context_tokens
    )
    memory = MemoryCapability(
        repository=ScopedMemoryRepository(workspace_store=MarkdownMemoryStore(tmp_path / "memory"))
    )

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        return ModelResponse(parts=[TextPart("ok")])

    agent = Agent(
        FunctionModel(model),
        instructions=AGENT_INSTRUCTIONS,
        toolsets=[build_skills_toolset([_skills_dir(tmp_path)]), _workspace_mcp()],
        capabilities=[memory, _mr_hub(), context],
    )
    await agent.run("hello")

    overhead = context.ledger.overhead
    assert overhead is not None
    assert overhead.system_prompt >= estimate_text_tokens(AGENT_INSTRUCTIONS)
    assert overhead.memory > 0
    assert overhead.skills > 0
    assert overhead.mcp_instructions == pytest.approx(estimate_text_tokens(MR_HUB_GUIDANCE), abs=2)
    assert [(server.server, server.tools) for server in overhead.mcp_servers] == [
        ("docs", 1),
        ("mr_hub", 2),
    ]
    # The skills and memory tools are the runtime's own.
    assert overhead.system_tool_count >= 5
    assert context.ledger.overhead_tokens == overhead.total


def test_the_measurements_survive_a_restart_with_the_chat() -> None:
    ledger = ContextTokenLedger()
    ledger.restore(
        {
            "calibration": 1.25,
            "auto_compact_tokens": 850_000,
            "request_tokens": 36_100,
            "cached_tokens": 35_400,
            "system_prompt": 9_000,
            "memory": 1_000,
            "skills": 9_700,
            "mcp_instructions": 500,
            "system_tools": 12_000,
            "system_tool_count": 51,
            "mcp_servers": [{"server": "desktop_mcp", "tools": 26, "tokens": 3_300}],
        }
    )
    assert ledger.overhead_tokens == 9_000 + 1_000 + 9_700 + 500 + 12_000 + 3_300
    assert ledger.calibration == 1.25
    assert (ledger.request_tokens, ledger.cached_tokens) == (36_100, 35_400)

    restored = ContextTokenLedger()
    restored.restore(ledger.snapshot(1_000_000, 0.85))
    assert (restored.overhead, restored.calibration) == (ledger.overhead, ledger.calibration)
    assert (restored.request_tokens, restored.cached_tokens) == (36_100, 35_400)

    # Anything else leaves a fresh ledger as it was; bad fields count nothing.
    for kept in (None, "garbage"):
        fresh = ContextTokenLedger()
        fresh.restore(kept)
        assert (fresh.overhead, fresh.calibration) == (None, 1.0)
    fresh = ContextTokenLedger()
    fresh.restore({"mcp_servers": "nope", "skills": -5, "calibration": True})
    assert (fresh.overhead_tokens, fresh.calibration) == (0, 1.0)


def test_the_breakdown_splits_the_measured_size_by_source() -> None:
    ledger = ContextTokenLedger(calibration=1.0)
    ledger.record_usage(None, 100_000, 97_500)
    ledger.restore(
        {
            "calibration": 2.0,
            "system_prompt": 5_000,
            "memory": 500,
            "skills": 4_000,
            "system_tools": 6_000,
            "system_tool_count": 40,
            "mcp_servers": [{"server": "desktop_mcp", "tools": 26, "tokens": 1_500}],
        }
    )
    info = {
        "tokens": 100_000,
        "context_window": 1_000_000,
        "breakdown": ledger.snapshot(1_000_000, 0.85),
    }

    breakdown = describe_chat_context(info)

    rows = {row.id: (row.tokens, row.count) for row in breakdown.categories}
    # Calibration doubles every estimated source; the conversation is the rest.
    assert rows == {
        "messages": (100_000 - 2 * (5_000 + 500 + 4_000 + 6_000 + 1_500), None),
        "system_prompt": (10_000, None),
        "memory": (1_000, None),
        "skills": (8_000, None),
        "system_tools": (12_000, 40),
        "mcp_tools": (3_000, 26),
    }
    assert sum(row.tokens for row in breakdown.categories) == breakdown.used_tokens == 100_000
    assert breakdown.auto_compact_tokens == 850_000
    assert breakdown.measured
    assert (breakdown.request_tokens, breakdown.cached_tokens) == (100_000, 97_500)
    assert [(s.server, s.tools, s.tokens) for s in breakdown.mcp_servers] == [("desktop_mcp", 26, 3_000)]


def test_before_a_measured_request_only_the_size_is_known() -> None:
    breakdown = describe_chat_context({"tokens": 36_118, "context_window": 1_000_000})
    assert not breakdown.measured
    assert breakdown.cached_tokens is None
    assert [(row.id, row.tokens) for row in breakdown.categories] == [("messages", 36_118)]
    assert describe_chat_context(None).used_tokens == 0
