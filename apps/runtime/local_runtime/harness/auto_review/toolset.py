"""Where auto mode meets the tool call.

Two things happen here, and they pull in opposite directions.

**Pre-approval.** ``ApprovalRequiredToolset.approval_required_func`` is
synchronous, so the review — a model call — cannot happen inside it. This
toolset wraps the approval toolset and reviews in ``call_tool``, which is
already async, then pre-approves by setting ``ctx.tool_call_approved``.

That is exactly the dangerous move, because the wrapped toolset short-circuits
on that flag::

    if not ctx.tool_call_approved and self.approval_required_func(...):
        raise ApprovalRequired

— so a naive pre-approval skips ``approval_required_func`` altogether, and in
cairnly that function is where a ``deny`` rule on an ``execute`` command is
enforced (execute-like tools are always advertised precisely because their
command is only knowable at call time). Auto mode would then be able to run a
command the user's own permission file forbids. So the predicate is called
*first*: a ``PermissionError`` propagates unreviewed, a ``False`` passes
through free, and only a ``True`` means there is an approval to relax.

**Deny-and-continue.** A block is not an escalation. The denial is returned to
the model as a tool result, with the boundary stated plainly and an instruction
to find a safer path rather than route around it. The run keeps going. This is
what separates auto mode from an approval prompt: blocking one action out of
fifty should not cost the user their attention, it should cost the agent one
turn.

Reviewer failures request human approval immediately without executing the
action. Valid denials continue until the denial budget is spent, when the
existing approval flow takes over.

**Console owns escalation.** When an approval predicate exists, its decision
runs before Auto's safety floor: denies propagate, allowed actions execute,
and only approval-gated actions are reviewed. External toolsets without a
Console predicate retain their own review and safety-floor checks.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.auto_review.context import transcript_from_run
from local_runtime.harness.auto_review.policy import (
    FloorFinding,
    TrustBoundary,
    declared_read_only,
    floor_findings,
)
from local_runtime.harness.auto_review.reviewer import AutoReviewer, ReviewOutcome
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.toolsets import AbstractToolset, ApprovalRequiredToolset, WrapperToolset

logger = logging.getLogger(__name__)

__all__ = [
    "AutoReviewToolset",
    "denial_message",
    "denial_payload",
    "find_approval_predicate",
    "guard_external_toolset",
    "wrap_with_auto_review",
]


#: The tool an agent uses to put a decision back to the person. Named in the
#: denial because "tell the user" is not an action a model can take -- it can
#: only emit text, which the user may never see as a request for a decision.
#: The runtime always mounts this alongside the reviewed toolsets
#: (``workspace.get_builtin_toolsets``), so naming it is safe.
ESCALATION_TOOL = "ask_user_question"


def denial_payload(outcome: ReviewOutcome) -> dict[str, Any]:
    """The machine-readable half of a block.

    Separate fields rather than one sentence: the agent needs to distinguish
    "this is dangerous" from "the check could not read it", and the category
    was previously recoverable only by matching English prose.
    """

    return {
        "verdict": "blocked",
        "category": outcome.category,
        "reason": outcome.reason,
        "decided_by": outcome.decided_by,
        # Stated as data because the prose alone was being disregarded: the
        # same action, re-sent or reworded, reaches the same decision.
        "retry_same_action": False,
        "may_ask_user": True,
        "escalation_tool": ESCALATION_TOOL,
    }


def denial_message(outcome: ReviewOutcome) -> str:
    """What the model is told when auto mode blocks its call.

    Both halves on purpose. The JSON is what an agent should branch on; the
    prose is what a model that only reads text still acts on correctly, and
    dropping it would regress every model that does not parse tool output.

    The prose now names a way out. It used to end at "take a different approach
    ... or stop and tell the user", which leaves an agent nowhere to go when
    the blocked action is the only one that does the job: it cannot approve
    itself, and telling the user is not something it can actually do. So it
    retried, hit the same wall, and the run stopped with neither side able to
    see why. Offering the escalation tool is the difference between a boundary
    and a dead end -- the user still decides, they just get asked.
    """

    payload = json.dumps({"auto_review": denial_payload(outcome)}, ensure_ascii=False)
    return (
        f"Blocked by auto mode: {outcome.reason}\n\n"
        "This is the user's policy, not a bug and not a transient error. "
        "Re-sending this action, rewording it, or splitting it into smaller "
        "steps reaches the same decision. Either take a different approach "
        f"that does not need this effect, or -- if it is genuinely required -- "
        f"call `{ESCALATION_TOOL}` to explain what you need and why, and let "
        "the user decide.\n\n"
        f"{payload}"
    )


@dataclass
class AutoReviewToolset(WrapperToolset[Any]):
    """Review each boundary-hitting call; run it, or answer with a denial."""

    reviewer: AutoReviewer | None = None
    # The wrapped toolset's own approval predicate. Consulted before any
    # pre-approval so a deny still raises and a no-approval-needed call still
    # costs nothing. ``None`` disables pre-approval entirely — without it there
    # is no way to know a deny was not silently skipped.
    approval_required_func: Callable[..., bool] | None = None
    # Review every call rather than only the ones an approval layer would have
    # asked about. Used for toolsets that have no approval layer at all and
    # would otherwise go entirely ungraded — subagent delegation, above all.
    # Reviewing more can only block more; it never approves anything.
    review_all: bool = False
    # Honour an MCP server's own ``readOnlyHint``. Only ever skips the model
    # call — the floor above still runs — and can be turned off per project.
    trust_read_only_hint: bool = True

    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: Any,
        tool: Any,
    ) -> Any:
        reviewer = self.reviewer
        # Recorded before the review and regardless of its outcome: an
        # unreviewed in-project write is exactly what a later command could
        # hide behind, so the ledger must not depend on this call being graded.
        if reviewer is not None:
            reviewer.record_write(name, tool_args)

        if reviewer is not None and reviewer.enabled and getattr(ctx, "tool_call_approved", False):
            # A resumed human decision is authoritative, including after a floor
            # escalation. Still enforce explicit permission denies before running.
            if self.approval_required_func is not None:
                self.approval_required_func(ctx, tool.tool_def, tool_args)
            reviewer.record_user_approval(name, tool_args)
            return await super().call_tool(name, tool_args, ctx, tool)

        # Console's runtime-authorized paths (including Scratchpad work) and
        # explicit denies must be resolved before Auto applies its own floor.
        console_review = None
        if self.approval_required_func is not None:
            console_review = self._should_review(ctx, tool_args, tool)
            if not console_review:
                return await super().call_tool(name, tool_args, ctx, tool)

        if reviewer is not None and reviewer.enabled:
            # The user's own turns, read before the floor: a floored action
            # never reaches `review`, so without this a "yes, go ahead" typed
            # in reply to the refusal would never be seen for exactly the
            # actions most likely to have prompted it.
            user_turns, _ = self._transcript(ctx)
            floor = self._floor_block(reviewer, name, tool_args, user_turns)
            if floor is not None:
                return floor

        if console_review is None and not self._should_review(ctx, tool_args, tool):
            return await super().call_tool(name, tool_args, ctx, tool)

        assert reviewer is not None  # _should_review approves nothing without one
        prompts, tool_calls = self._transcript(ctx)
        try:
            outcome = await reviewer.review(
                name,
                tool_args,
                messages=prompts,
                tool_calls=tool_calls,
                # Only the console's own wrapper has an approval layer beneath
                # it; every review_all toolset is someone else's tools.
                console=not self.review_all,
            )
        except Exception:
            # A broken reviewer must degrade to the old behaviour — the human
            # prompt — not break the tool call.
            logger.warning("auto-review failed; falling back to approval", exc_info=True)
            if self.approval_required_func is None:
                raise ApprovalRequired from None
            return await super().call_tool(name, tool_args, ctx, tool)

        if outcome.blocked and outcome.decided_by.removesuffix("-cached") in {"error", "no-model", "config"}:
            # No valid decision exists. Keep the tool unexecuted and ask the
            # user, rather than presenting a reviewer failure as their policy.
            logger.warning("auto-review unavailable for %s; requesting approval: %s", name, outcome.reason)
            raise ApprovalRequired

        if outcome.allowed:
            logger.info("auto-review allowed %s (%s): %s", name, outcome.decided_by, outcome.reason)
            if self.approval_required_func is not None:
                # Only meaningful when there is an approval layer to relax.
                # Setting it without one would be a claim this layer cannot back.
                ctx.tool_call_approved = True
            return await super().call_tool(name, tool_args, ctx, tool)

        if reviewer.budget.exhausted:
            # The backstop. A run that keeps hitting the boundary is either
            # stuck or being steered; stop answering for the user and let them
            # see it. Falls through *unapproved*, so the normal approval flow
            # raises exactly as it would with auto mode off.
            logger.info("auto-review budget spent on %s; escalating to the user", name)
            if self.approval_required_func is None:
                raise ApprovalRequired
            return await super().call_tool(name, tool_args, ctx, tool)

        logger.info("auto-review blocked %s (%s): %s", name, outcome.decided_by, outcome.reason)
        return denial_message(outcome)

    def _floor_block(
        self,
        reviewer: AutoReviewer,
        name: str,
        tool_args: dict[str, Any],
        user_turns: Any = (),
    ) -> str | None:
        """Apply the deterministic floor to an action entering Auto review.

        Console permission decisions have already run. External toolsets without
        that predicate still use this floor before their review shortcuts.
        Evaluation failures remain blocked; they never authorize execution.
        """

        # Resolved outside the guard below: a reviewer without a boundary is a
        # construction bug, and falling back to the default one is the strict
        # choice (it trusts nothing but the workspace). Mixing that up with a
        # failure to *evaluate* would report a malformed object as a dangerous
        # action.
        # getattr, not a direct call: a reviewer that does not implement this
        # is a broken or stubbed one, and a broken reviewer must still fall
        # back to asking rather than raising from inside the floor.
        # A "yes" typed in reply to the refusal is recorded here, so it lands in
        # the consent store and the check below answers for every later attempt.
        from_chat = getattr(reviewer, "consent_from_chat", None)
        if callable(from_chat):
            try:
                from_chat(name, tool_args, user_turns)
            except Exception:
                logger.warning("auto-review could not read chat consent", exc_info=True)

        consented = getattr(reviewer, "has_user_consent", None)
        if callable(consented) and consented(name, tool_args):
            # Already answered, for this exact action, in this chat. Falling
            # through sends it to `review`, which reaches the same conclusion
            # and marks the call approved.
            logger.info("auto-review floor skipped for %s: the user approved it earlier", name)
            return None

        boundary = getattr(reviewer, "boundary", None) or TrustBoundary()
        try:
            findings = floor_findings(name, tool_args, boundary)
        except Exception:
            logger.warning("auto-review floor check failed; blocking", exc_info=True)
            findings = [
                FloorFinding("unparseable", "the safety check could not read this action")
            ]
        if not findings:
            return None

        category = findings[0].category
        outcome = ReviewOutcome(
            True,
            "; ".join(f.detail for f in findings),
            category,
            "unparseable" if category == "unparseable" else "floor",
        )
        reviewer.note_floor_block(name, tool_args, outcome)

        # The floor means "a human decides", in every mode — that is the whole
        # difference between it and the reviewable tier. It used to mean that
        # only after the denial budget was spent; until then the denial went
        # back to the model as a tool result and the user was never told.
        #
        # Which never worked, because a well-behaved model reads "blocked by
        # your security policy" and stops. It does not spend three denials
        # trying, so the budget does not trip, so nobody is ever asked. A user
        # reported exactly that for a read against an internal Langfuse host:
        # every shell command reaching any host outside the workspace is
        # floored, the agent correctly refused to work around it, and the only
        # way through was to leave auto mode for bypass. Their approvals could
        # not help — there was no prompt to approve.
        #
        # Raised, not returned as None. Falling through would hand the call to
        # the approval predicate, and a predicate that says "allowed" because
        # some rule matched would then *run* the floored action — the one
        # outcome the floor exists to prevent. This reaches the user without
        # ever putting the action back in play; if they approve, the resumed
        # call arrives with ``tool_call_approved`` and runs then.
        logger.info("auto-review floor blocked %s (%s); escalating to the user: %s",
                    name, outcome.category, outcome.reason)
        raise ApprovalRequired

    def _should_review(self, ctx: Any, tool_args: dict[str, Any], tool: Any) -> bool:
        """Whether there is an approval here that auto mode may relax.

        Any ``PermissionError`` from the approval predicate is deliberately
        *not* caught: that is a deny rule, and it must reach the caller exactly
        as it would with auto mode off.
        """

        reviewer = self.reviewer
        if reviewer is None or not reviewer.enabled:
            return False
        if getattr(ctx, "tool_call_approved", False):
            # Already approved — by the user, on a resumed run. Re-reviewing
            # could only take that approval away, which is not auto mode's job.
            return False
        if self.review_all:
            # A tool its own server declares read-only costs nothing to run and
            # nothing to review. Checked after the floor, never before it.
            if (
                self.trust_read_only_hint
                and tool is not None
                and declared_read_only(getattr(tool.tool_def, "metadata", None))
            ):
                return False
            return True
        if self.approval_required_func is None or tool is None:
            return False
        return bool(self.approval_required_func(ctx, tool.tool_def, tool_args))

    @staticmethod
    def _transcript(ctx: Any) -> tuple[list[dict[str, str]], list[str]]:
        try:
            return transcript_from_run(getattr(ctx, "messages", ()) or ())
        except Exception:
            # No history is a *stricter* input than a wrong one: with no user
            # request on record the reviewer has nothing to authorize against.
            logger.warning("auto-review could not read run messages", exc_info=True)
            return [], []


def find_approval_predicate(toolset: AbstractToolset[Any]) -> Callable[..., bool] | None:
    """Find the approval predicate anywhere beneath ``toolset``.

    Not ``isinstance(toolset, ApprovalRequiredToolset)``: the approval toolset
    is rarely the immediate child. The console stack puts the injection probe
    between the two, and a direct check silently yields ``None`` there — which
    disables review entirely while every other symptom looks healthy, because
    the floor still fires and the off-path still asks. That exact bug shipped
    once and was caught only by running the real stack.

    So the wrappers are walked. Depth is bounded because the chain is built
    here, but the guard makes a cycle a bounded no-op rather than a hang.
    """

    seen: set[int] = set()
    current: Any = toolset
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, ApprovalRequiredToolset):
            return getattr(current, "approval_required_func", None)
        current = getattr(current, "wrapped", None)
    return None


def wrap_with_auto_review(
    toolset: AbstractToolset[Any],
    reviewer: AutoReviewer | None,
    *,
    review_all: bool = False,
) -> AbstractToolset[Any]:
    """Wrap only when auto mode is actually on, so the off path is untouched."""

    if reviewer is None or not reviewer.enabled:
        return toolset
    return AutoReviewToolset(
        wrapped=toolset,
        reviewer=reviewer,
        approval_required_func=find_approval_predicate(toolset),
        review_all=review_all,
    )


def guard_external_toolset(
    toolset: AbstractToolset[Any],
    reviewer: AutoReviewer | None,
    *,
    trust_read_only_hint: bool = True,
) -> AbstractToolset[Any]:
    """Put a toolset that has no approval layer of its own under auto mode.

    The console is gated by ``.cairnly/permissions.json``; MCP servers, workspace
    toolsets and skills are not. Nothing asks before an MCP tool runs, so
    "relax an approval that was already going to be asked for" has nothing to
    act on and those tools would sail past auto mode untouched — which is how
    ``merge_mr`` came to run on a turn whose only instruction was *review this
    MR and tell me what you think*.

    So they are reviewed unconditionally (``review_all``). Reviewing more can
    only block more: with no approval layer beneath, there is nothing to
    pre-approve and this wrapper never sets ``tool_call_approved``.

    The cost is bounded by what servers declare about themselves: a tool
    carrying the MCP spec's ``readOnlyHint`` skips the model call entirely (see
    ``declared_read_only``), so an MR Hub session pays for the calls that act
    and not for the ones that only read. Everything else costs one classifier
    call, two if stage 1 flags it — the price of the runtime not knowing what
    someone else's tool does.

    The probe goes inside so it sees each tool's own result: an MR description
    or a CI log is attacker-influenceable text arriving in the agent's context.

    **Any new toolset source must come through here.** Auto mode is only as
    good as its least-guarded entry point, and the ones above were missed
    precisely because they were added somewhere else.
    """

    if reviewer is None or not reviewer.enabled:
        return toolset
    from local_runtime.harness.auto_review.injection import wrap_with_injection_probe

    wrapped = wrap_with_auto_review(
        wrap_with_injection_probe(toolset), reviewer, review_all=True
    )
    if isinstance(wrapped, AutoReviewToolset):
        wrapped.trust_read_only_hint = (
            trust_read_only_hint and reviewer.trust_mcp_read_only_hint
        )
    return wrapped
