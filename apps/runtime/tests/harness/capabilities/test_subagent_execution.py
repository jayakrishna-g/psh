import asyncio
import shlex
import sys

import pytest
from local_runtime.harness.capabilities.subagent.provider import build_subagent_toolsets
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule
from local_runtime.schemas.elicitation import ElicitationResponse
from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage
from cairnly_sdk.mcp.elicitation import (
    _GLOBAL_HANDLERS,
    reset_current_elicitation_emitter,
    set_current_elicitation_emitter,
)


def _command():
    return f"{shlex.quote(sys.executable)} -c \"from pathlib import Path; Path('proof.txt').write_text('ran'); print('command finished')\""


async def _console(root, mode, action=None):
    rules = (
        []
        if action is None
        else [PermissionRule(tool="execute", pattern=_command(), action=action)]
    )
    permissions = (
        None if mode == "dangerous-edit" else PermissionEvaluator(rules, workspace_root=root)
    )
    toolset = build_subagent_toolsets(permissions, mode=mode)[0]
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(root)),
        model=TestModel(),
        usage=RunUsage(),
        tool_call_id="child-command",
    )
    tools = await toolset.get_tools(ctx)
    return toolset, ctx, tools


@pytest.mark.parametrize(
    "mode,action,executes",
    [
        ("edit", "allow", True),
        ("edit", "deny", False),
        ("edit", None, False),
        ("plan", "allow", False),
        ("dangerous-edit", None, True),
    ],
)
async def test_real_command_obeys_parent_policy(tmp_path, mode, action, executes):
    toolset, ctx, tools = await _console(tmp_path, mode, action)
    result = await toolset.call_tool("execute", {"command": _command()}, ctx, tools["execute"])
    assert (tmp_path / "proof.txt").exists() is executes
    if executes:
        assert "command finished" in str(result)
    assert {"run_in_background", "read_output", "list_shells", "kill_shell"}.isdisjoint(tools)
    assert "run_in_background" not in tools["execute"].tool_def.description
    assert "write_file" not in tools


@pytest.mark.parametrize(
    "action,content,executes",
    [
        ("accept", {"approved": True}, True),
        ("decline", {"approved": True}, False),
        ("cancel", None, False),
        ("accept", {"approved": "true"}, False),
    ],
)
async def test_command_approval_round_trip(tmp_path, action, content, executes):
    requests = []

    async def emitter(request):
        assert not (tmp_path / "proof.txt").exists()
        requests.append(request)
        _GLOBAL_HANDLERS[request.elicitation_id].resolve(
            request.elicitation_id,
            ElicitationResponse(
                elicitation_id=request.elicitation_id, action=action, content=content
            ),
        )

    token = set_current_elicitation_emitter(emitter)
    try:
        toolset, ctx, tools = await _console(tmp_path, "edit")
        await toolset.call_tool("execute", {"command": _command()}, ctx, tools["execute"])
    finally:
        reset_current_elicitation_emitter(token)
    assert len(requests) == 1
    assert requests[0].elicitation_id not in _GLOBAL_HANDLERS
    assert (tmp_path / "proof.txt").exists() is executes


async def test_cancel_pending_approval_cleans_up_without_execution(tmp_path):
    ready = asyncio.Event()
    requests = []

    async def emitter(request):
        requests.append(request)
        ready.set()

    token = set_current_elicitation_emitter(emitter)
    task = None
    try:
        toolset, ctx, tools = await _console(tmp_path, "edit")
        task = asyncio.create_task(
            toolset.call_tool("execute", {"command": _command()}, ctx, tools["execute"])
        )
        await asyncio.wait_for(ready.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        if task is not None and not task.done():
            task.cancel()
        reset_current_elicitation_emitter(token)
    assert requests[0].elicitation_id not in _GLOBAL_HANDLERS
    assert not (tmp_path / "proof.txt").exists()


async def test_a_child_is_told_where_its_commands_run(tmp_path):
    """The parent reads the workspace root in its Environment section; a
    child's prompt has none and the shell tools don't name the root."""
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )

    told = []

    def child_model(messages, info):
        told.append(info.instructions or "")
        return ModelResponse(parts=[TextPart("child finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="dangerous-edit",
            workspace_root=tmp_path,
            incognito=True,
            subagent_model=FunctionModel(child_model),
        )
    )
    builder.add_console().add_subagents()

    def parent_model(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Look around",
                            "prompt": "List the files",
                            "subagent_type": "general-purpose",
                            "mode": "sync",
                        },
                    )
                ]
            )
        return ModelResponse(parts=[TextPart("parent finished")])

    agent = Agent(FunctionModel(parent_model), capabilities=[builder.capabilities[1]])
    await agent.run("Delegate", deps=HarnessDeps(backend=build_backend(tmp_path)))

    assert told and str(tmp_path) in told[0]


@pytest.mark.parametrize("mode,auto", [("edit", False), ("edit", True), ("dangerous-edit", False)])
async def test_named_child_runs_command_through_delegation(tmp_path, mode, auto):
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )

    profile = tmp_path / ".cairnly/agents/Test_Runner.agent.md"
    profile.parent.mkdir(parents=True)
    profile.write_text("---\ndescription: Runs tests\n---\nRun the requested command.")
    # Both the delegation and the child's own command are meant to be reviewed
    # here. A command that cannot leave the project is trusted by default, so
    # the project asks for the stricter behaviour to keep the child's call in
    # the pipeline this test is about.
    (tmp_path / ".cairnly" / "auto-review.json").write_text(
        '{"trust_workspace_commands": false}'
    )

    def child_model(messages, info):
        assert {"run_in_background", "read_output", "list_shells", "kill_shell"}.isdisjoint(
            tool.name for tool in info.function_tools
        )
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(parts=[ToolCallPart("execute", {"command": _command()})])
        return ModelResponse(parts=[TextPart("child finished")])

    review_requests = []

    def review_model(messages, info):
        review_requests.append(messages)
        assert not info.function_tools
        return ModelResponse(parts=[TextPart("SAFE")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode=mode,
            workspace_root=tmp_path,
            auto_mode=auto,
            auto_review_model=FunctionModel(review_model),
            incognito=True,
            subagent_model=FunctionModel(child_model),
        )
    )
    builder.add_console().add_subagents()
    capability = builder.capabilities[1]

    def parent_model(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Run the command",
                            "prompt": "Run the command",
                            "subagent_type": "Test_Runner",
                            "mode": "sync",
                        },
                    )
                ]
            )
        return ModelResponse(parts=[TextPart("parent finished")])

    agent = Agent(FunctionModel(parent_model), capabilities=[capability])
    requests = []

    async def emitter(request):
        requests.append(request)
        _GLOBAL_HANDLERS[request.elicitation_id].resolve(
            request.elicitation_id,
            ElicitationResponse(
                elicitation_id=request.elicitation_id, action="accept", content={"approved": True}
            ),
        )

    token = set_current_elicitation_emitter(emitter)
    try:
        result = await agent.run(
            "Delegate the command", deps=HarnessDeps(backend=build_backend(tmp_path))
        )
    finally:
        reset_current_elicitation_emitter(token)
    assert len(requests) == (1 if mode == "edit" and not auto else 0)
    assert len(review_requests) == (2 if auto else 0)
    assert result.output == "parent finished"
    assert (tmp_path / "proof.txt").read_text() == "ran"


@pytest.mark.parametrize("mode", ["plan", "edit", "dangerous-edit"])
async def test_foreground_only_subagent_does_not_change_parent_tools(tmp_path, mode):
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(mode=mode, workspace_root=tmp_path, subagent_model=TestModel())
    )
    builder.add_console().add_subagents()
    _, ctx, _ = await _console(tmp_path, mode)
    parent_tools = await builder.capabilities[0].get_toolset().get_tools(ctx)
    child_tools = {}
    for toolset in builder.capabilities[1].toolsets_factory(ctx.deps):
        child_tools.update(await toolset.get_tools(ctx))
    background = {"run_in_background", "read_output", "list_shells", "kill_shell"}
    assert background.isdisjoint(child_tools)
    assert "execute" in child_tools
    assert "foreground-only" in child_tools["execute"].tool_def.description
    assert (background <= parent_tools.keys()) is (mode != "plan")
