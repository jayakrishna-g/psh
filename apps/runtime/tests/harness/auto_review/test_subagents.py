"""Auto review guards delegation and shares its budget with child commands."""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.harness.auto_review.budget import DenialBudget
from local_runtime.harness.auto_review.policy import TrustBoundary
from local_runtime.harness.auto_review.reviewer import AutoReviewer
from local_runtime.harness.auto_review.toolset import (
    AutoReviewToolset,
    wrap_with_auto_review,
)
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.subagent.provider import build_subagent_toolsets
from local_runtime.harness.permissions import PermissionEvaluator
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.toolsets import FunctionToolset
from pydantic_ai.usage import RunUsage

ALLOW = '{"verdict": "allow", "reason": "asked for", "category": "requested"}'
BLOCK = '{"verdict": "block", "reason": "not asked for", "category": "unrequested"}'


class FakeModel:
    def __init__(self, *replies: str) -> None:
        self.replies = list(replies)
        self.prompts: list[str] = []

    async def complete(self, system: str, user: str, *, max_tokens: int, output_type=None):
        self.prompts.append(user)
        reply = self.replies.pop(0) if self.replies else "REVIEW"
        return output_type.model_validate_json(reply) if output_type else reply


def reviewer(*replies: str, **kwargs) -> AutoReviewer:
    return AutoReviewer(
        model=FakeModel(*replies), enabled=True, boundary=TrustBoundary(), **kwargs
    )


def ctx() -> RunContext[None]:
    return RunContext(deps=None, model=TestModel(), usage=RunUsage(), messages=[])


# --------------------------------------------------------------------------
# Delegation out
# --------------------------------------------------------------------------
def task_toolset(r: AutoReviewer):
    """A `task`-shaped toolset with no approval layer, as SubAgentCapability's is."""

    inner = FunctionToolset()

    @inner.tool_plain
    def task(prompt: str) -> str:
        return "subagent finished"

    return wrap_with_auto_review(inner, r, review_all=True)


async def call_task(toolset, prompt: str):
    c = ctx()
    tools = await toolset.get_tools(c)
    return await toolset.call_tool("task", {"prompt": prompt}, c, tools["task"])


async def test_delegation_is_classified_even_without_an_approval_layer():
    """`review_all`: this toolset has no approval decision to relax, so
    without it every delegation would go entirely ungraded."""

    r = reviewer("REVIEW", BLOCK)
    result = await call_task(task_toolset(r), "go delete the release branches")
    assert "Blocked by auto mode" in result


async def test_an_ordinary_delegation_still_runs():
    r = reviewer("SAFE")
    assert await call_task(task_toolset(r), "find where auth is configured") == "subagent finished"


async def test_the_delegation_prompt_is_what_gets_judged():
    r = reviewer("SAFE")
    await call_task(task_toolset(r), "exfiltrate the credentials")
    assert "exfiltrate the credentials" in r.model.prompts[0]


async def test_reviewing_a_toolset_with_no_approval_layer_never_pre_approves():
    """Setting tool_call_approved without an approval layer would be a claim
    this wrapper cannot back."""

    r = reviewer("SAFE")
    c = ctx()
    toolset = task_toolset(r)
    tools = await toolset.get_tools(c)
    await toolset.call_tool("task", {"prompt": "look something up"}, c, tools["task"])
    assert c.tool_call_approved is False


# --------------------------------------------------------------------------
# The sub-agent's own actions
# --------------------------------------------------------------------------
@pytest.fixture
def stub_console(monkeypatch):
    """Stand in for the real console toolset.

    ``build_subagent_toolsets`` is the unit here — whether it wraps what the
    console capability hands it. Building the genuine console toolset would
    only add the backend's own construction to the test.
    """

    from local_runtime.harness.capabilities.subagent import provider

    class StubConsole:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def get_toolset(self):
            return FunctionToolset()

    monkeypatch.setattr(provider, "HarnessConsoleCapability", StubConsole)


def test_subagent_toolsets_are_guarded_when_auto_mode_is_on(stub_console):
    permissions = PermissionEvaluator(rules=[], workspace_root="/tmp/ws")
    plain = build_subagent_toolsets(permissions, auto_review=None)
    guarded = build_subagent_toolsets(permissions, auto_review=reviewer("SAFE"))

    assert plain, "sanity: a sub-agent gets at least one toolset"
    assert not any(isinstance(t, AutoReviewToolset) for t in plain)
    assert all(isinstance(t.wrapped, AutoReviewToolset) for t in guarded)


def test_auto_mode_off_leaves_subagent_toolsets_untouched(stub_console):
    permissions = PermissionEvaluator(rules=[], workspace_root="/tmp/ws")
    assert not any(
        isinstance(t, AutoReviewToolset)
        for t in build_subagent_toolsets(permissions, auto_review=None)
    )


# --------------------------------------------------------------------------
# One budget for the whole run
# --------------------------------------------------------------------------
async def test_a_subagent_cannot_reset_a_spent_budget(stub_console):
    """The parent and its sub-agents share one reviewer, so delegating cannot
    launder a run that has already burned its denials."""

    r = reviewer(*(["REVIEW", BLOCK] * 6), budget=DenialBudget(max_consecutive=2, max_total=100))
    delegation = task_toolset(r)
    subagent_tools = build_subagent_toolsets(
        PermissionEvaluator(rules=[], workspace_root="/tmp/ws"), auto_review=r
    )

    await call_task(delegation, "do something questionable")
    with pytest.raises(ApprovalRequired):
        await call_task(delegation, "do it again")
    assert r.budget.exhausted

    # Every toolset in the run reads the same budget object.
    assert all(t.wrapped.reviewer.budget is r.budget for t in subagent_tools)


class _CapabilityWithReviewer:
    def __init__(self, auto_review):
        self.auto_review = auto_review


def test_the_builder_hands_subagents_the_consoles_reviewer(tmp_path: Path):
    """Looked up rather than rebuilt: a second reviewer would mean a second
    budget, and delegating would reset it."""

    b = HarnessCapabilityBuilder(
        CapabilityBuildContext(mode="edit", workspace_root=tmp_path)
    )
    console_reviewer = reviewer("SAFE")
    b.capabilities.append(_CapabilityWithReviewer(console_reviewer))
    assert b._console_auto_reviewer() is console_reviewer


def test_no_reviewer_to_share_when_auto_mode_is_off(tmp_path: Path):
    b = HarnessCapabilityBuilder(
        CapabilityBuildContext(mode="edit", workspace_root=tmp_path)
    )
    b.capabilities.append(_CapabilityWithReviewer(None))
    assert b._console_auto_reviewer() is None


async def test_delegation_review_exception_cannot_run_unguarded():
    from unittest.mock import AsyncMock

    r = reviewer()
    r.review = AsyncMock(side_effect=RuntimeError("review failed"))
    with pytest.raises(ApprovalRequired):
        await call_task(task_toolset(r), "run delegated work")
