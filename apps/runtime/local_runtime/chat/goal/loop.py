"""Does another turn happen, and what is it told?

This is the whole of goal mode's control flow, kept apart from the session so
it can be driven and read without a database or a model. It decides one thing
per round: stop, or go again with this instruction.

Each round boundary is a checkpoint. The record is written with the round
number and the verdict that produced it *before* the next turn starts, so a
crash resumes at the last completed round rather than a half-finished one.
Nothing is replayed -- the transcript is the state, the record is the cursor.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from local_runtime.chat.goal.context import goal_context
from local_runtime.chat.goal.models import (
    EVALUATION_FAILURE_LIMIT,
    NO_PROGRESS_LIMIT,
    GoalPhase,
    GoalRecord,
    GoalVerdict,
    Verdict,
)

logger = logging.getLogger(__name__)

__all__ = ["RoundOutcome", "advance", "checkin_prompt", "resume_prompt", "retry_prompt"]


@dataclass(frozen=True)
class RoundOutcome:
    """What happens after a turn: the new record, and the next instruction."""

    record: GoalRecord
    # None means stop. Anything else is the prompt for the next turn, as
    # runtime context (see `context.py`).
    next_prompt: str | None
    # What the user is told about this round, in their own words.
    note: str
    # The transcript's status line for the next turn, when there is one.
    summary: str = ""
    # What kind of turn the next one is: another round, or the handover a
    # budget ends on.
    step: str = "continue"

    @property
    def should_continue(self) -> bool:
        return self.next_prompt is not None


def _continue_prompt(record: GoalRecord, reason: str) -> str:
    """What the next turn is told.

    The evaluator's reason is the instruction, which is the whole of trajectory
    alignment: the second model is not only deciding when to stop, it is saying
    what to do next. The objective is repeated because a long run compacts, and
    the condition is the one thing that must not be lost from the context.
    """

    return goal_context(
        record,
        f"It is not met yet; <what_remains> is what the check says is left. "
        f"Continue working toward the goal. This is round {record.rounds + 1} of at most "
        f"{record.max_rounds}. Work on what remains; do not restate the goal.\n"
        # A round can run for hours, and everything the user sees -- the
        # indicator, the verdict -- only updates at its edges. The todo list
        # is the one surface that updates *inside* a round, so a long run is
        # legible while it happens instead of only once it stops. Beta
        # feedback asked for exactly this, comparing it with harnesses that
        # keep a visible checklist.
        "If you have a todo list, keep your todo list current as you go: one item per step, marked "
        "done as you finish it, so progress is visible without being asked "
        "for.\n"
        # And say what the wait is for. "Polling every minute for up to 40"
        # is something a user can plan around; silence is not.
        "When you start something that takes a while -- a pipeline, a long "
        "command, a wait -- say what you are waiting for, how you will check "
        "it, and how long you will keep checking before giving up.",
        remains=reason,
    )


def _wrap_up_prompt(record: GoalRecord, reason: str, *, bound: str) -> str:
    """The last turn of a goal that ran out of budget.

    Codex treats budget exhaustion as a soft stop rather than an abort: the
    turn in flight is allowed to finish and write down where things got to.
    The same applies here. A run that simply goes quiet at the cap leaves
    half-finished work with no account of it, and the next person -- often the
    same person tomorrow -- has to rediscover the state by reading the diff.

    ``bound`` names the budget that actually ran out. Two of them end here and
    they are not interchangeable: telling a model it reached the round limit
    when it reached the token budget is false, and it is false in the one turn
    whose whole purpose is an accurate account of where the work stands.
    """

    return goal_context(
        record,
        f"{bound}, so stop here rather than starting anything new. Write a short "
        "handover instead: what you changed, what is verified and how, what is left, "
        "and what you would do next. Do not begin new work.",
        remains=reason,
    )


def checkin_prompt(record: GoalRecord, tasks: str) -> str:
    """The turn delivered when background work has kept a goal waiting.

    Claude Code asks the same three things, and the order matters: read what
    the work has produced, keep waiting if it is progressing, and fix or stop
    it if it is not. A check-in that only said "still waiting?" would invite
    the agent to start something new beside work already in flight, which is
    the thing the deferral exists to prevent.
    """

    return goal_context(
        record,
        "Work you started is still running and this goal has been waiting on it. "
        "Read what the tasks in <running> have produced so far. If they are "
        "progressing, say so and keep waiting. If one is stuck, finished without "
        "reporting, or failing, fix it or stop it. Do not start new work toward the "
        "goal while they are running.",
        running=tasks,
    )


def retry_prompt(record: GoalRecord, failure: str) -> str:
    """The turn after a transient failure.

    Not the original prompt: that turn may have done work before it failed,
    and replaying it would repeat whatever landed. The goal and what remains
    are what the loop knows, and they are enough to carry on from.
    """

    return goal_context(
        record,
        f"The previous turn failed before it finished ({failure}). Carry on toward "
        "the goal. Check what already landed before redoing anything.",
        remains=record.last_verdict.reason if record.last_verdict else None,
    )


def resume_prompt(record: GoalRecord) -> str:
    """The turn a Resume starts: the user said go again, with nothing typed."""

    return goal_context(
        record,
        "The user resumed this goal. Continue working toward it from where the "
        "work stands; check the current state before redoing anything.",
        remains=record.last_verdict.reason if record.last_verdict else None,
    )


def advance(
    record: GoalRecord,
    verdict: GoalVerdict,
    *,
    used_tools: bool,
    cumulative_tokens: int = 0,
) -> RoundOutcome:
    """Fold one turn's result into the goal, and decide what happens next.

    ``used_tools`` is what separates working from talking. A model that answers
    the evaluator every round without touching anything looks like progress to
    a round counter, and that is the shape a goal loop fails in: it spends the
    budget having a conversation with its own judge.
    """

    record = record.next_revision(
        rounds=record.rounds + 1,
        last_verdict=verdict,
        # A round ran, so neither the retry run nor the wait is current any
        # more. Three retries *in a row* is what pauses a goal, and the next
        # wait starts its own clock.
        retries=0,
        waiting_since=None,
        checkins=0,
        # The judge's own call is part of what this goal cost, so it lands on
        # the record before any budget is checked below.
        evaluator_tokens=record.evaluator_tokens + max(0, verdict.tokens),
        no_progress_rounds=0 if used_tools else record.no_progress_rounds + 1,
        failed_evaluations=record.failed_evaluations + 1 if verdict.failed else 0,
    )

    # Nothing has been judging the run. Stop rather than spend the remaining
    # budget handing the agent the evaluator's own error as its instruction.
    if record.failed_evaluations >= EVALUATION_FAILURE_LIMIT:
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.PAUSED),
            None,
            (
                f"Paused: the goal check failed {record.failed_evaluations} times in a row "
                f"({verdict.reason}). The goal is still set — press Resume to carry on."
            ),
        )

    if verdict.verdict is Verdict.MET:
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.COMPLETE),
            None,
            f"Goal met: {verdict.reason}",
        )

    if verdict.verdict is Verdict.IMPOSSIBLE:
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.BLOCKED, blocked_reason=verdict.reason),
            None,
            f"Goal cannot be met: {verdict.reason}",
        )

    # Not yet. Three ways that still ends here.
    if record.no_progress_rounds >= NO_PROGRESS_LIMIT:
        # Deliberately paused rather than blocked: nothing says the goal is
        # unreachable, only that this run stopped doing anything. Resume
        # carries it on.
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.PAUSED),
            None,
            (
                f"Paused after {record.no_progress_rounds} rounds with no tool use. "
                "The goal is still set — press Resume to carry on."
            ),
        )

    # Codex's primary cost lever, and the one a round count is a poor proxy
    # for: rounds vary wildly in spend, so 24 of them is not a number anyone
    # can price. Checked before the round cap because when a goal is given a
    # token budget that budget is the thing the user actually meant.
    if record.over_token_budget(cumulative_tokens):
        spent = record.tokens_spent(cumulative_tokens)
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.PAUSED),
            _wrap_up_prompt(
                record,
                verdict.reason,
                bound=(
                    f"This goal has used its token budget ({spent} of {record.max_tokens})"
                ),
            ),
            (
                f"Token budget reached ({spent} of {record.max_tokens}). Wrapping up "
                "with a summary; the goal is still set — press Resume to carry on."
            ),
            "Goal · token budget reached, writing a handover",
            "handover",
        )

    if record.rounds_left <= 0:
        # A soft stop, taking Codex's shape for a budget-limited goal: the last
        # turn is spent writing down where the work got to, instead of the run
        # simply going quiet at the cap. Half-finished work with no account of
        # it is the expensive outcome, because the next person has to rediscover
        # the state. Still `paused`, not `blocked` -- nothing has said the goal
        # is unreachable.
        return RoundOutcome(
            record.next_revision(phase=GoalPhase.PAUSED),
            _wrap_up_prompt(
                record,
                verdict.reason,
                bound=(
                    f"This is round {record.rounds} of {record.max_rounds}, "
                    "the round limit for this goal"
                ),
            ),
            (
                f"Round limit reached ({record.rounds}). Wrapping up with a summary; "
                "the goal is still set — press Resume to carry on."
            ),
            "Goal · round limit reached, writing a handover",
            "handover",
        )

    return RoundOutcome(
        record,
        _continue_prompt(record, verdict.reason),
        verdict.reason,
        f"Goal · round {record.rounds + 1} of {record.max_rounds}: {verdict.reason}",
    )


def retry_wait(attempt: int) -> int:
    """Seconds before the next automatic retry: 5, 15, 45.

    Backing off matters more than the exact numbers. An upstream that just
    refused is unlikely to be ready a second later, and hammering it is how a
    transient failure becomes a rate limit -- which is the kind that stops the
    goal rather than retrying it.
    """

    return min(5 * (3 ** max(0, attempt - 1)), 60)


#: What a check-in says when the task listing could not be read at all. The
#: check-in is still worth delivering: the agent can look for itself.
TASKS_UNREADABLE = "(the running tasks could not be listed)"


def running_task_lines(snapshots: Iterable[Mapping[str, Any]]) -> str:
    """The still-running work, as the check-in prompt lists it."""

    lines = [
        f"- {s.get('kind') or 'task'} {s.get('task_id') or '?'}: "
        f"{(s.get('description') or s.get('command') or '').strip()[:200] or '(no description)'}"
        for s in snapshots
        if s.get("running")
    ]
    return "\n".join(lines) or "(nothing is reporting as running any more)"
