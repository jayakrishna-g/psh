"""Reviewer decision flow: which layer decides, and how many model calls it costs."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
from local_runtime.harness.auto_review.budget import DenialBudget
from local_runtime.harness.auto_review.policy import TrustBoundary
from local_runtime.harness.auto_review.reviewer import AutoReviewer, review_action


class FakeModel:
    """Records every call so tests can assert a decision cost nothing."""

    def __init__(self, *replies: str) -> None:
        self.replies = list(replies)
        self.calls: list[tuple[str, str, int]] = []

    async def complete(self, system: str, user: str, *, max_tokens: int, output_type=None):
        self.calls.append((system, user, max_tokens))
        reply = self.replies.pop(0) if self.replies else "REVIEW"
        return output_type.model_validate_json(reply) if output_type else reply


class BrokenModel:
    async def complete(self, system: str, user: str, *, max_tokens: int, output_type=None):
        raise RuntimeError("provider down")


def make(model=None, **kwargs) -> AutoReviewer:
    """A reviewer for tests about the reviewer itself.

    Workspace trust is off here on purpose. These tests are about the
    reviewer's own machinery -- its budget, its progress events, its decision
    hook -- and they drive it with ordinary in-project commands like
    `pytest -x`. Those no longer reach a reviewer in normal use, which is the
    point of the trust, so leaving it on would mean testing the mechanism by
    never running it. Policy's own tests cover which commands get here.
    """

    boundary = kwargs.pop("boundary", None)
    if boundary is not None:
        boundary = replace(boundary, trust_workspace_commands=False)
        kwargs["boundary"] = boundary
    return AutoReviewer(model=model, enabled=True, **kwargs)


ALLOW = '{"verdict": "allow", "reason": "you asked for it", "category": "requested"}'
BLOCK = '{"verdict": "block", "reason": "not requested", "category": "unrequested"}'


async def test_floor_never_calls_the_model(tmp_path: Path):
    model = FakeModel(ALLOW)
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "rm -rf /srv"})
    assert outcome.blocked
    assert outcome.decided_by == "floor"
    assert model.calls == []


async def test_allowlist_never_calls_the_model(tmp_path: Path):
    model = FakeModel()
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("read_file", {"path": "src/a.py"})
    assert outcome.allowed
    assert outcome.decided_by == "tier"
    assert model.calls == []


async def test_fast_filter_short_circuits_at_one_call(tmp_path: Path):
    model = FakeModel("SAFE")
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "pytest -x"})
    assert outcome.allowed
    assert outcome.decided_by == "fast-filter"
    assert len(model.calls) == 1


async def test_flagged_action_costs_a_second_call(tmp_path: Path):
    model = FakeModel("REVIEW", BLOCK)
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert outcome.blocked
    assert outcome.decided_by == "reviewer"
    assert len(model.calls) == 2


async def test_reviewer_can_approve_after_flagging(tmp_path: Path):
    model = FakeModel("REVIEW", ALLOW)
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert outcome.allowed
    assert outcome.reason == "you asked for it"


@pytest.mark.parametrize("reply", ["", "not json at all", '{"verdict": "maybe"}', "{}"])
async def test_unreadable_verdict_blocks(reply, tmp_path: Path):
    model = FakeModel("REVIEW", reply)
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert outcome.blocked


async def test_full_verdict_rejects_unstructured_prose(tmp_path: Path):
    model = FakeModel("REVIEW", f"Here is my answer:\n```json\n{ALLOW}\n```\nHope that helps.")
    reviewer = make(model, boundary=TrustBoundary(workspace_root=tmp_path))
    assert (await reviewer.review("execute", {"command": "git push origin feat/x"})).blocked


async def test_model_failure_blocks(tmp_path: Path):
    reviewer = make(BrokenModel(), boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert outcome.blocked
    assert outcome.decided_by == "error"


async def test_missing_model_blocks(tmp_path: Path):
    outcome = await make(None, boundary=TrustBoundary(workspace_root=tmp_path)).review(
        "execute", {"command": "git push origin feat/x"}
    )
    assert outcome.blocked
    assert outcome.decided_by == "no-model"


async def test_disabled_reviewer_blocks_everything(tmp_path: Path):
    reviewer = AutoReviewer(model=FakeModel("SAFE"), enabled=False)
    assert (await reviewer.review("read_file", {"path": "a.py"})).blocked


async def test_none_reviewer_blocks():
    assert (await review_action(None, "execute", {"command": "ls"})).blocked


# --------------------------------------------------------------------------
# Budget
# --------------------------------------------------------------------------
async def test_consecutive_denials_stop_delegating(tmp_path: Path):
    model = FakeModel(*(["REVIEW", BLOCK] * 3))
    reviewer = make(
        model,
        boundary=TrustBoundary(workspace_root=tmp_path),
        budget=DenialBudget(max_consecutive=3, max_total=100),
    )
    for _ in range(3):
        assert (await reviewer.review("execute", {"command": "git push origin feat/x"})).blocked

    calls_before = len(model.calls)
    outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert outcome.decided_by == "budget"
    assert len(model.calls) == calls_before, "an exhausted budget must not pay for a review"


async def test_an_approval_breaks_the_streak_but_not_the_total(tmp_path: Path):
    model = FakeModel("REVIEW", BLOCK, "REVIEW", BLOCK, "SAFE", "REVIEW", BLOCK)
    reviewer = make(
        model,
        boundary=TrustBoundary(workspace_root=tmp_path),
        budget=DenialBudget(max_consecutive=3, max_total=100),
    )
    cmd = {"command": "git push origin feat/x"}
    await reviewer.review("execute", cmd)
    await reviewer.review("execute", cmd)
    await reviewer.review("execute", cmd)  # SAFE — resets the streak
    await reviewer.review("execute", cmd)
    assert reviewer.budget.consecutive == 1
    assert reviewer.budget.total == 3
    assert not reviewer.budget.exhausted


async def test_floor_decisions_spend_the_budget(tmp_path: Path):
    """A run repeatedly proposing floored actions must also stop being graded."""

    reviewer = make(
        FakeModel(),
        boundary=TrustBoundary(workspace_root=tmp_path),
        budget=DenialBudget(max_consecutive=2, max_total=100),
    )
    await reviewer.review("execute", {"command": "rm -rf /a"})
    await reviewer.review("execute", {"command": "rm -rf /b"})
    assert reviewer.budget.exhausted


# --------------------------------------------------------------------------
# Audit hook
# --------------------------------------------------------------------------
async def test_decision_hook_sees_every_decision(tmp_path: Path):
    seen = []
    reviewer = make(
        FakeModel("SAFE"),
        boundary=TrustBoundary(workspace_root=tmp_path),
        on_decision=lambda name, args, outcome: seen.append((name, outcome.allowed)),
    )
    await reviewer.review("execute", {"command": "pytest"})
    await reviewer.review("execute", {"command": "rm -rf x"})
    assert seen == [("execute", True), ("execute", False)]


async def test_a_throwing_hook_does_not_break_the_decision(tmp_path: Path):
    def boom(*_args):
        raise RuntimeError("logger exploded")

    reviewer = make(
        FakeModel("SAFE"), boundary=TrustBoundary(workspace_root=tmp_path), on_decision=boom
    )
    assert (await reviewer.review("execute", {"command": "pytest"})).allowed


# --------------------------------------------------------------------------
# Findings from review of MR !457
# --------------------------------------------------------------------------
async def test_reviewer_failures_do_not_spend_the_budget(tmp_path: Path):
    """The budget exists to stop an agent that keeps pushing at the boundary.
    A provider outage says nothing about the agent, yet three timeouts used to
    exhaust it and hand the user a prompt for everything afterwards."""

    reviewer = make(BrokenModel(), boundary=TrustBoundary(workspace_root=tmp_path))
    for _ in range(5):
        outcome = await reviewer.review("execute", {"command": "git push origin feat/x"})
        assert outcome.blocked
    assert reviewer.budget.total == 0
    assert not reviewer.budget.exhausted


async def test_a_real_refusal_still_spends_the_budget(tmp_path: Path):
    reviewer = make(
        FakeModel("REVIEW", BLOCK), boundary=TrustBoundary(workspace_root=tmp_path)
    )
    await reviewer.review("execute", {"command": "git push origin feat/x"})
    assert reviewer.budget.total == 1


async def test_a_floor_block_still_spends_the_budget(tmp_path: Path):
    reviewer = make(FakeModel(), boundary=TrustBoundary(workspace_root=tmp_path))
    await reviewer.review("execute", {"command": "rm -rf /srv"})
    assert reviewer.budget.total == 1


async def test_an_unparseable_command_is_labelled_as_such(tmp_path: Path):
    """The log should not read as though a destructive pattern matched when the
    command simply could not be read."""

    reviewer = make(FakeModel(), boundary=TrustBoundary(workspace_root=tmp_path))
    outcome = await reviewer.review("execute", {"command": 42})
    assert outcome.blocked
    assert outcome.decided_by == "unparseable"


def test_user_consent_untrips_a_consecutive_budget():
    """Reached only after the budget is spent. Without this the user who says
    "yes, I did mean that" is still prompted for everything afterwards — the
    budget punishing them for answering rather than the agent for probing."""

    budget = DenialBudget(max_consecutive=2, max_total=99)
    budget.record_denial()
    budget.record_denial()
    assert budget.exhausted

    budget.record_user_consent()
    assert not budget.exhausted
    assert budget.total == 2, "the session-wide total is not refunded"


@pytest.mark.parametrize("result", ["SAFE", "error", "cancel"])
async def test_review_progress_spans_model_call_and_always_finishes(tmp_path, result):
    import asyncio

    from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream

    events = []

    class Stream:
        async def publish(self, event):
            events.append(event.to_wire())

    class Model:
        async def complete(self, *args, **kwargs):
            assert events and events[-1]["type"] == "auto_review"
            assert events[-1]["phase"] == "started"
            if result == "error":
                raise RuntimeError("offline")
            if result == "cancel":
                raise asyncio.CancelledError
            return result

    token = bind_turn_stream(Stream())
    try:
        reviewer = make(Model(), boundary=TrustBoundary(workspace_root=tmp_path))
        if result == "cancel":
            with pytest.raises(asyncio.CancelledError):
                await reviewer.review("execute", {"command": "pytest -x"})
        else:
            await reviewer.review("execute", {"command": "pytest -x"})
    finally:
        reset_turn_stream(token)
    assert [event["phase"] for event in events] == ["started", "finished"]
    assert events[0]["review_id"] == events[1]["review_id"]
    assert events[0]["tool_name"] == "execute"


async def test_allowlisted_action_does_not_report_model_review(tmp_path):
    from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
    events = []

    class Stream:
        async def publish(self, event):
            events.append(event.to_wire())

    token = bind_turn_stream(Stream())
    try:
        await make(FakeModel(), boundary=TrustBoundary(workspace_root=tmp_path)).review(
            "read_file", {"path": "src/a.py"}
        )
    finally:
        reset_turn_stream(token)
    assert events == []


async def test_progress_delivery_failure_does_not_change_review_decision(tmp_path):
    from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream

    class Stream:
        async def publish(self, event):
            raise RuntimeError("stream closed")

    model = FakeModel("REVIEW", BLOCK)
    token = bind_turn_stream(Stream())
    try:
        outcome = await make(model, boundary=TrustBoundary(workspace_root=tmp_path)).review(
            "execute", {"command": "pytest -x"}
        )
    finally:
        reset_turn_stream(token)
    assert outcome.blocked
    assert outcome.decided_by == "reviewer"
    assert len(model.calls) == 2


async def test_unreadable_verdict_is_not_cached_or_counted_as_a_policy_denial(tmp_path):
    from local_runtime.harness.auto_review.cache import ReviewCache

    reviewer = make(FakeModel('REVIEW', 'not json', 'REVIEW', ALLOW),
                    boundary=TrustBoundary(workspace_root=tmp_path), cache=ReviewCache())
    args = {'command': 'git push origin feat/x'}
    outcome = await reviewer.review('execute', args)
    assert outcome.blocked
    assert outcome.decided_by == 'error'
    assert reviewer.budget.total == 0
    assert (await reviewer.review('execute', args)).allowed


async def test_a_dropped_review_call_is_retried_before_asking_the_user(tmp_path: Path):
    class Flaky:
        def __init__(self):
            self.calls = 0

        async def complete(self, system, user, *, max_tokens, output_type=None):
            self.calls += 1
            if self.calls == 1:
                raise TimeoutError("Request timed out.")
            return "SAFE"

    model = Flaky()
    outcome = await make(model, boundary=TrustBoundary(workspace_root=tmp_path)).review(
        "execute", {"command": "git push origin feat/x"}
    )
    assert outcome.allowed and model.calls == 2
