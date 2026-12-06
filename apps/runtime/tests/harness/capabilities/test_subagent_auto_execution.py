"""Exercise the actual child console, review pipeline, and nested approvals."""

import shlex
import sys
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule
from local_runtime.schemas.elicitation import ElicitationResponse
from pydantic_ai.messages import ModelRequest, UserPromptPart
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage
from cairnly_sdk.mcp.elicitation import (
    _GLOBAL_HANDLERS,
    reset_current_elicitation_emitter,
    set_current_elicitation_emitter,
)

BLOCK = '{"verdict":"block","reason":"not requested","category":"unrequested"}'


class ReviewModel:
    def __init__(self, *answers):
        self.answers = list(answers)
        self.prompts = []

    async def complete(self, system, user, *, max_tokens, output_type=None):
        self.prompts.append(user)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return output_type.model_validate_json(answer) if output_type is not None else answer


async def build(tmp_path, model, *, mode="edit", rules=(), auto=True):
    (tmp_path / "runner.py").write_text(
        "from pathlib import Path\nPath('proof.txt').write_text('ran')\nprint('finished')\n"
    )
    # These tests are about the review pipeline a child's commands go through,
    # not about the in-workspace default. Running a script in the project is
    # trusted now, which would skip the model entirely and leave nothing here
    # to assert, so the project asks for the stricter behaviour explicitly.
    (tmp_path / ".cairnly").mkdir(exist_ok=True)
    (tmp_path / ".cairnly" / "auto-review.json").write_text(
        '{"trust_workspace_commands": false}'
    )
    command = f"{shlex.quote(sys.executable)} runner.py"
    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode=mode,
            workspace_root=tmp_path,
            auto_mode=auto,
            auto_review_model=model,
            subagent_model=TestModel(),
            incognito=True,
        ),
        permissions_loader=lambda root: PermissionEvaluator(list(rules), workspace_root=root),
    )
    builder.add_console().add_subagents()
    console, subagents = builder.capabilities[:2]
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
        tool_call_id="child-execute",
        messages=[ModelRequest(parts=[UserPromptPart("Run runner.py")])],
    )
    toolset = subagents.toolsets_factory(ctx.deps)[0]
    tools = await toolset.get_tools(ctx)
    assert {"run_in_background", "read_output", "list_shells", "kill_shell"}.isdisjoint(tools)
    return console, subagents, toolset, ctx, tools, command


async def execute(toolset, ctx, tools, command):
    # Each invocation has its own context, as it does in a model run.
    return await toolset.call_tool("execute", {"command": command}, replace(ctx), tools["execute"])


@pytest.mark.parametrize(
    "answers,allowed",
    [
        (["SAFE"], True),
        (["REVIEW", BLOCK], False),
        ([RuntimeError("provider unavailable")], False),
        (["REVIEW", "not a verdict"], False),
    ],
)
async def test_auto_reviews_real_child_commands(tmp_path, answers, allowed):
    model = ReviewModel(*answers)
    console, subagents, toolset, ctx, tools, command = await build(tmp_path, model)
    assert toolset.wrapped.reviewer is console.auto_review is subagents._auto_review
    result = await execute(toolset, ctx, tools, command)
    assert (tmp_path / "proof.txt").exists() is allowed
    assert model.prompts and "Run runner.py" in model.prompts[0]
    if not allowed:
        expected = "Blocked by auto mode" if answers == ["REVIEW", BLOCK] else "approval was declined or unavailable"
        assert expected in result


async def test_child_uses_narrowed_parent_permissions(tmp_path):
    model = ReviewModel("SAFE")
    rule = PermissionRule(tool="execute", pattern=f"{sys.executable}*", action="allow")
    console, _, toolset, ctx, tools, command = await build(tmp_path, model, rules=[rule])
    assert console.permissions.rules == []
    await execute(toolset, ctx, tools, command)
    assert len(model.prompts) == 1
    assert (tmp_path / "proof.txt").read_text() == "ran"


@pytest.mark.parametrize("mode,action", [("plan", "allow"), ("edit", "deny")])
async def test_auto_cannot_override_plan_or_explicit_denial(tmp_path, mode, action):
    model = ReviewModel("SAFE")
    _, _, toolset, ctx, tools, command = await build(
        tmp_path,
        model,
        mode=mode,
        rules=[PermissionRule(tool="execute", pattern="*", action=action)],
    )
    result = await execute(toolset, ctx, tools, command)
    assert "Error:" in result
    assert not model.prompts
    assert not (tmp_path / "proof.txt").exists()


@pytest.mark.parametrize("approved", [True, False])
async def test_exhausted_shared_budget_prompts_once(tmp_path, approved):
    console, _, toolset, ctx, tools, command = await build(tmp_path, ReviewModel("REVIEW", BLOCK))
    console.auto_review.budget.max_consecutive = 1
    requests = []

    async def emitter(request):
        assert not (tmp_path / "proof.txt").exists()
        requests.append(request)
        _GLOBAL_HANDLERS[request.elicitation_id].resolve(
            request.elicitation_id,
            ElicitationResponse(
                elicitation_id=request.elicitation_id, content={"approved": approved}
            ),
        )

    token = set_current_elicitation_emitter(emitter)
    try:
        await execute(toolset, ctx, tools, command)
    finally:
        reset_current_elicitation_emitter(token)
    assert len(requests) == 1
    assert (tmp_path / "proof.txt").exists() is approved
    assert console.auto_review.budget.exhausted is (not approved)


async def test_floor_escalation_honors_human_consent(tmp_path):
    console, _, toolset, ctx, tools, _ = await build(
        tmp_path, ReviewModel(),
        rules=[PermissionRule(tool="execute", pattern="cat .env", action="ask")],
    )
    (tmp_path / ".env").write_text("TEST_FIXTURE_ONLY")
    console.auto_review.budget.max_consecutive = 1
    requests = []

    async def emitter(request):
        requests.append(request)
        _GLOBAL_HANDLERS[request.elicitation_id].resolve(
            request.elicitation_id,
            ElicitationResponse(elicitation_id=request.elicitation_id, content={"approved": True}),
        )

    token = set_current_elicitation_emitter(emitter)
    try:
        result = await execute(toolset, ctx, tools, "cat .env")
    finally:
        reset_current_elicitation_emitter(token)
    assert len(requests) == 1, result
    assert "TEST_FIXTURE_ONLY" in result
    assert not console.auto_review.budget.exhausted


async def test_unexpected_review_failure_without_client_cannot_execute(tmp_path):
    console, _, toolset, ctx, tools, command = await build(tmp_path, ReviewModel())
    console.auto_review.review = AsyncMock(side_effect=RuntimeError("broken reviewer"))
    result = await execute(toolset, ctx, tools, command)
    assert "approval was declined or unavailable" in result
    assert not (tmp_path / "proof.txt").exists()
