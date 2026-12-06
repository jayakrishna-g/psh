from __future__ import annotations

from pathlib import Path

from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.capabilities.subagent.context import SubAgentContextManagerCapability
from local_runtime.harness.capabilities.subagent.provider import (
    build_general_purpose_subagent,
)
from local_runtime.harness.context_tokens import count_runtime_context_tokens
from local_runtime.harness.permissions import PermissionEvaluator
from local_runtime.mcp.defaults import MR_HUB_SERVER_ID
from local_runtime.memory import MarkdownMemoryStore
from pydantic_ai import RunContext
from pydantic_ai.models.test import TestModel
from pydantic_ai.usage import RunUsage
from tests.builtin_plugins import builtin_snapshot


def _build_names(mode: str, **kwargs: object) -> list[str]:
    result = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(mode=mode, plugins=builtin_snapshot(), **kwargs)
        )
        .add_standard_stack()
        .build()
    )
    return [type(capability).__name__ for capability in result.capabilities]


def test_builder_default_stack_order_in_every_mode() -> None:
    expected = [
        "HarnessConsoleCapability",
        "TimeCapability",
        "RuntimeTodoCapability",
        "RuntimeWebFetchCapability",
        "WebSearch",
        "MemoryCapability",
        "PlanCapability",
        "PersonalizationCapability",
        "RequestUsageEventCapability",
        "ToolRetryFloorCapability",
        "ToolErrorShield",
        "ImageCapability",
    ]

    for mode in ("edit", "plan", "dangerous-edit"):
        assert _build_names(mode) == expected


async def test_builder_uses_runtime_web_fetch_tool() -> None:
    result = (
        HarnessCapabilityBuilder(CapabilityBuildContext(mode="edit", plugins=builtin_snapshot())).add_standard_stack().build()
    )

    web_fetch = next(
        capability
        for capability in result.capabilities
        if type(capability).__name__ == "RuntimeWebFetchCapability"
    )

    toolset = web_fetch.get_toolset()
    assert toolset is not None
    tools = await toolset.get_tools(RunContext(deps=None, model=TestModel(), usage=RunUsage()))
    assert "web_fetch" in tools
    assert tools["web_fetch"].tool_def.name == "web_fetch"


def test_builder_passes_model_input_capabilities_to_console() -> None:
    result = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode="edit",
                supports_image_input=True,
                supports_document_input=False,
            )
        )
        .add_standard_stack()
        .build()
    )

    console = next(
        capability
        for capability in result.capabilities
        if isinstance(capability, HarnessConsoleCapability)
    )
    assert console.image_support is True
    assert console.document_support is False


def test_builder_exposes_plan_writer_only_in_plan_mode() -> None:
    for mode, should_write in (
        ("edit", False),
        ("plan", True),
        ("dangerous-edit", False),
    ):
        result = (
            HarnessCapabilityBuilder(CapabilityBuildContext(mode=mode, plugins=builtin_snapshot())).add_standard_stack().build()
        )
        plan = next(
            capability
            for capability in result.capabilities
            if type(capability).__name__ == "PlanCapability"
        )
        toolset = plan.get_toolset()
        assert toolset is not None
        names = {tool.name for tool in toolset.tools.values()}
        assert ("write_plan" in names) is should_write
        assert ("edit_plan" in names) is should_write


def test_builder_gives_plan_mode_read_only_memory(tmp_path: Path) -> None:
    store = MarkdownMemoryStore(tmp_path / "memory")

    for mode, should_write in (
        ("edit", True),
        ("plan", False),
        ("dangerous-edit", True),
    ):
        result = (
            HarnessCapabilityBuilder(CapabilityBuildContext(mode=mode, memory_store=store, plugins=builtin_snapshot()))
            .add_standard_stack()
            .build()
        )
        memory = next(
            capability
            for capability in result.capabilities
            if type(capability).__name__ == "MemoryCapability"
        )
        toolset = memory.get_toolset()
        assert toolset is not None
        names = {tool.name for tool in toolset.tools.values()}
        assert ("write_memory_entry" in names) is should_write
        assert ("forget_memory_entry" in names) is should_write


def test_builder_loads_permissions_only_for_policy_modes(tmp_path: Path) -> None:
    calls: list[Path | None] = []

    def _load_permissions(workspace_root: Path | None) -> PermissionEvaluator:
        calls.append(workspace_root)
        return PermissionEvaluator([])

    for mode in ("edit", "plan", "dangerous-edit"):
        result = (
            HarnessCapabilityBuilder(
                CapabilityBuildContext(mode=mode, workspace_root=tmp_path),
                permissions_loader=_load_permissions,
            )
            .add_standard_stack()
            .build()
        )
        if mode == "dangerous-edit":
            assert result.permissions is None
        else:
            assert result.permissions is not None

    assert calls == [tmp_path, tmp_path]


def test_builder_runtime_default_mcp_requires_auth_and_honors_disable() -> None:
    # MR Hub, the only runtime default, is a per-chat opt-in, so without it
    # RuntimeDefaultMCPCapability never appears regardless of auth state.
    assert "RuntimeDefaultMCPCapability" not in _build_names("edit")
    assert "RuntimeDefaultMCPCapability" not in _build_names(
        "edit",
        authenticated_cairnly_user={"id": "user-1"},
    )
    assert "RuntimeDefaultMCPCapability" not in _build_names(
        "edit",
        authenticated_cairnly_user={"id": "user-1"},
        disabled_runtime_default_mcp_server_ids={MR_HUB_SERVER_ID},
    )


def test_subagent_context_manager_uses_runtime_token_counter() -> None:
    # Subagents run browser tools too — their context manager must use the
    # bounded multimodal counter, or one screenshot (stringified to ~700k
    # "tokens" by the upstream counter) force-compacts the whole history.
    config = build_general_purpose_subagent(
        subagent_model=TestModel(),
        context_window=1000,
        compact_threshold=0.85,
    )

    context_caps = [
        capability
        for capability in config["agent_kwargs"]["capabilities"]
        if isinstance(capability, SubAgentContextManagerCapability)
    ]

    assert len(context_caps) == 1
    assert context_caps[0].token_counter is count_runtime_context_tokens

    scratchpad = next(
        capability
        for capability in config["agent_kwargs"]["capabilities"]
        if type(capability).__name__ == "ScratchpadCapability"
    )
    assert scratchpad.get_toolset() is None
    assert any(
        type(capability).__name__ == "PersonalizationCapability"
        for capability in config["agent_kwargs"]["capabilities"]
    )


def test_builder_adds_subagents_and_context_manager_when_model_supplied() -> None:
    names = _build_names(
        "edit",
        subagent_model=TestModel(),
        context_window=1000,
        llm_id="llm-x",
    )

    assert names == [
        "HarnessConsoleCapability",
        "TimeCapability",
        "RuntimeTodoCapability",
        "RuntimeWebFetchCapability",
        "WebSearch",
        "MemoryCapability",
        "PlanCapability",
        "PersonalizationCapability",
        "RequestUsageEventCapability",
        "ToolRetryFloorCapability",
        "RuntimeSubAgentCapability",
        "SubAgentTracingCapability",
        "DurableContextManagerCapability",
        "ToolErrorShield",
        "ImageCapability",
    ]
