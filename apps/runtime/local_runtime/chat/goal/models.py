"""What a goal is, on disk and in memory.

One completion condition per chat, carried across turns and restarts. The
record is the cursor into a run; the transcript is the state. Nothing here
replays anything.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any

__all__ = [
    "GoalPhase",
    "GoalRecord",
    "GoalVerdict",
    "Verdict",
    "MAX_OBJECTIVE_CHARS",
    "DEFAULT_MAX_ROUNDS",
    "EVALUATION_FAILURE_LIMIT",
    "NO_PROGRESS_LIMIT",
]

# Long enough for a condition that names its evidence and its constraints,
# short enough that it cannot become the prompt itself.
MAX_OBJECTIVE_CHARS = 4_000

# The evaluator's reason is model-generated text that becomes the next turn's
# instruction, the note shown to the user, and part of the persisted record.
# Bounding it keeps one odd answer from bloating all three; the evaluator's own
# reply is capped far below this, so a reason that reaches the limit is already
# a sign something went wrong.
MAX_REASON_CHARS = 2_000

# How many times a transient failure is retried on its own before the goal
# pauses instead. Claude Code uses three, and the reasoning is the same: a
# failure that has not cleared in three attempts is not clearing on its own,
# and continuing to retry spends the budget on an upstream nobody is fixing.
RETRY_LIMIT = 3

# How long background work may keep a goal waiting before a check-in is due,
# and how far the interval grows. Claude Code waits 30 minutes, then doubles
# each time up to four times the first interval, so the agent is asked to look
# at stuck work without being asked constantly.
CHECKIN_MINUTES = 30
CHECKIN_BACKOFF_CAP = 4
# A goal that has not finished in this many rounds is not going to; the user
# gets it back rather than discovering the spend later.
DEFAULT_MAX_ROUNDS = 24
# Rounds without a tool call before the loop gives up. A model answering the
# evaluator without doing anything looks like progress to a round counter, so
# this counts work rather than turns.
NO_PROGRESS_LIMIT = 3
# Consecutive failed evaluations before the loop stops. Without this a broken
# evaluator is indistinguishable from a goal that is merely unfinished: every
# round resolves to "not yet", the agent is handed the failure as its next
# instruction, and the full round budget is spent with nothing judging it.
EVALUATION_FAILURE_LIMIT = 3


class GoalPhase(StrEnum):
    ACTIVE = "active"
    PAUSED = "paused"
    BLOCKED = "blocked"
    COMPLETE = "complete"

    @property
    def is_final(self) -> bool:
        return self in (GoalPhase.BLOCKED, GoalPhase.COMPLETE)


class Verdict(StrEnum):
    MET = "met"
    NOT_YET = "not_yet"
    IMPOSSIBLE = "impossible"


def clean_reason(reason: str) -> str:
    """A reason safe to put in a prompt, a note and the record.

    Two things happen here. It is bounded, because the text is a model's and
    ends up in three places at once. And the angle brackets that delimit the
    prompt's own sections are neutralised: the reason is embedded between
    ``<what_remains>`` tags, so a reason containing a closing tag would end
    that section early and have whatever followed read as instruction rather
    than as the evaluator's answer. The evaluator reads a transcript it does
    not control, so that text is not guaranteed to be benign.
    """

    text = " ".join(str(reason or "").split())
    text = text.replace("<", "\u2039").replace(">", "\u203a")
    if len(text) > MAX_REASON_CHARS:
        text = text[:MAX_REASON_CHARS].rstrip() + "\u2026"
    return text


@dataclass(frozen=True)
class GoalVerdict:
    """One answer from the evaluator, with the reason it gave.

    ``failed`` marks an answer the evaluator could not actually produce. It is
    still a ``not_yet`` -- a broken evaluator must never be able to end a goal
    as met -- but the loop has to be able to tell the two apart, or it cannot
    notice that nothing has been judging the run.
    """

    verdict: Verdict
    reason: str
    at: str = field(default_factory=lambda: datetime.now(UTC).isoformat(timespec="seconds"))
    failed: bool = False
    # What this evaluation itself cost. The judge is a model call too, and a
    # spend figure that leaves it out understates the goal by one call per
    # round -- which is exactly the number a token budget is measured against.
    tokens: int = 0

    def __post_init__(self) -> None:
        # Cleaned once, here, so the prompt builder, the note and the stored
        # record cannot each forget to do it.
        object.__setattr__(self, "reason", clean_reason(self.reason))

    def as_json(self) -> dict[str, Any]:
        return {
            "verdict": self.verdict.value,
            "reason": self.reason,
            "at": self.at,
            "failed": self.failed,
            "tokens": self.tokens,
        }

    @classmethod
    def from_json(cls, raw: object) -> GoalVerdict | None:
        if not isinstance(raw, dict):
            return None
        try:
            verdict = Verdict(str(raw.get("verdict")))
        except ValueError:
            return None
        return cls(
            verdict=verdict,
            reason=str(raw.get("reason") or ""),
            at=str(raw.get("at") or ""),
            failed=bool(raw.get("failed")),
            tokens=raw["tokens"] if isinstance(raw.get("tokens"), int) and raw["tokens"] > 0 else 0,
        )


@dataclass(frozen=True)
class GoalRecord:
    """A goal as it is stored. Immutable; every change makes a new revision."""

    id: str
    objective: str
    phase: GoalPhase = GoalPhase.ACTIVE
    revision: int = 1
    rounds: int = 0
    no_progress_rounds: int = 0
    failed_evaluations: int = 0
    # Token spend is measured against the chat's cumulative usage at the moment
    # the goal was set (or last resumed), the way Claude Code rebaselines its
    # token counter on resume. Storing the baseline rather than a running total
    # means a crash mid-round cannot double-count.
    tokens_at_start: int = 0
    max_tokens: int | None = None
    # The evaluations this goal has paid for, added up. Kept apart from the
    # baseline because it is not in the chat's cumulative usage at all: the
    # judge is a side call and side calls never reach `record_turn`.
    evaluator_tokens: int = 0
    # Consecutive automatic retries after a transient failure. Reset by any
    # round that actually ran, so three *in a row* is what pauses the goal.
    retries: int = 0
    # Whether the user still wants this goal worked on. Durable, unlike
    # `armed`, which is this process's loop state and is deliberately not
    # stored -- a goal restored from disk must not start working with nobody
    # watching. This is the other half of that: the intent survives, so when
    # the user comes back to the chat the run picks up instead of sitting
    # there needing a button. Pause, Clear and any final phase clear it.
    auto_resume: bool = True
    # When background work started keeping this goal waiting, and how many
    # check-ins have been delivered since. Both clear as soon as a round runs:
    # the wait is over, so the next one starts its own clock.
    waiting_since: str | None = None
    checkins: int = 0
    max_rounds: int = DEFAULT_MAX_ROUNDS
    blocked_reason: str | None = None
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat(timespec="seconds"))
    # When the *current* run began. Distinct from `created_at`, which never
    # moves: Claude Code resets the timer on resume along with the turn count
    # and the token baseline, so a resumed goal reports the time this run has
    # taken rather than the time since the condition was first written.
    started_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat(timespec="seconds"))
    # When the run finished, for a goal that reached a final phase. Set once
    # and never moved, so an achieved goal reports how long it *took* rather
    # than how long ago it was set -- without it the duration keeps growing
    # after the work is over, and a goal met in four minutes reads as a day
    # old tomorrow.
    ended_at: str | None = None
    last_verdict: GoalVerdict | None = None

    @classmethod
    def create(
        cls,
        objective: str,
        *,
        max_rounds: int = DEFAULT_MAX_ROUNDS,
        tokens_at_start: int = 0,
        max_tokens: int | None = None,
    ) -> GoalRecord:
        return cls(
            id=f"goal_{uuid.uuid4().hex[:12]}",
            objective=objective.strip()[:MAX_OBJECTIVE_CHARS],
            max_rounds=max(1, int(max_rounds)),
            tokens_at_start=max(0, int(tokens_at_start)),
            max_tokens=max_tokens if max_tokens and max_tokens > 0 else None,
        )

    def checkin_due(self, *, first_minutes: int = CHECKIN_MINUTES, now: datetime | None = None) -> bool:
        """Whether background work has kept this goal waiting long enough.

        The interval doubles after each check-in, capped at
        ``CHECKIN_BACKOFF_CAP`` times the first: 30 minutes, then an hour, then
        two, and two from then on. Work that is progressing should not be
        interrupted every half hour for the rest of the day.

        ``first_minutes <= 0`` turns check-ins off, which is what the env var
        does when it is set to zero.
        """

        if first_minutes <= 0 or not self.waiting_since:
            return False
        try:
            since = datetime.fromisoformat(self.waiting_since)
        except (TypeError, ValueError):
            return False
        if since.tzinfo is None:
            since = since.replace(tzinfo=UTC)
        factor = min(2 ** self.checkins, CHECKIN_BACKOFF_CAP)
        due_after = first_minutes * 60 * factor
        return ((now or datetime.now(UTC)) - since).total_seconds() >= due_after

    def elapsed_seconds(self, now: datetime | None = None) -> int:
        """How long the current run has been going, in whole seconds.

        Clamped at zero, and zero for a record whose timestamp cannot be read:
        a goal restored from a build that never wrote one has no run to time,
        and a negative duration is worse than no duration.
        """

        try:
            started = datetime.fromisoformat(self.started_at or self.created_at)
        except (TypeError, ValueError):
            return 0
        if started.tzinfo is None:
            started = started.replace(tzinfo=UTC)
        # A finished run is measured to where it finished. Otherwise the clock
        # is still the live one.
        end = now or datetime.now(UTC)
        if self.ended_at:
            try:
                stamped = datetime.fromisoformat(self.ended_at)
                end = stamped.replace(tzinfo=UTC) if stamped.tzinfo is None else stamped
            except (TypeError, ValueError):
                pass
        return max(0, int((end - started).total_seconds()))

    def tokens_spent(self, cumulative_tokens: int) -> int:
        """Spend since this goal was set, from the chat's cumulative usage.

        Clamped at zero: a chat whose cumulative counter was reset underneath a
        running goal would otherwise report negative spend, and a negative
        number next to a budget reads as "plenty left".
        """

        return max(0, int(cumulative_tokens) - self.tokens_at_start) + self.evaluator_tokens

    def over_token_budget(self, cumulative_tokens: int) -> bool:
        return self.max_tokens is not None and self.tokens_spent(cumulative_tokens) >= self.max_tokens

    @property
    def rounds_left(self) -> int:
        return max(0, self.max_rounds - self.rounds)

    @property
    def is_runnable(self) -> bool:
        """Whether another turn may be taken for this goal.

        Phase and budget only. Whether the loop is *armed* is deliberately not
        part of the record: a goal restored from disk is active but not armed,
        so nothing resumes headlessly. ``resumes_on_attach`` is what decides
        whether the user reopening the chat picks the run back up.
        """

        return self.phase is GoalPhase.ACTIVE and self.rounds_left > 0

    @property
    def resumes_on_attach(self) -> bool:
        """Whether reopening this chat should start the goal's next round.

        ``armed`` is process state and is deliberately never stored, so a
        Runtime restart leaves a goal active-but-idle: the condition is
        remembered and nothing is running. That is right for a headless
        start -- work must not resume with nobody watching -- but on its own
        it left the user with a goal that needed a button pressed to carry
        on, which is not what "set a goal and leave" promises.

        This is the other half of that rule. A client reads the goal when it
        opens the chat, so someone *is* watching by definition. Pause, Clear
        and any final phase clear ``auto_resume``, so only a run that was
        interrupted comes back by itself.
        """

        return self.auto_resume and self.is_runnable

    def next_revision(self, **changes: Any) -> GoalRecord:
        """The next revision of this record, with ``changes`` applied.

        A phase that is final stamps ``ended_at`` here rather than at the call
        sites. Every state change goes through this one funnel, and "a finished
        run has an end time" is an invariant of the record rather than
        something each caller should have to remember -- there are two ways to
        finish and both would otherwise need the same line. An explicit
        ``ended_at`` in ``changes`` still wins, which is what lets a resume
        clear it.
        """

        phase = changes.get("phase", self.phase)
        if (
            isinstance(phase, GoalPhase)
            and phase.is_final
            and "ended_at" not in changes
            and self.ended_at is None
        ):
            changes["ended_at"] = datetime.now(UTC).isoformat(timespec="seconds")
        return replace(self, revision=self.revision + 1, **changes)

    def as_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "objective": self.objective,
            "phase": self.phase.value,
            "revision": self.revision,
            "rounds": self.rounds,
            "no_progress_rounds": self.no_progress_rounds,
            "failed_evaluations": self.failed_evaluations,
            "tokens_at_start": self.tokens_at_start,
            "evaluator_tokens": self.evaluator_tokens,
            "retries": self.retries,
            "auto_resume": self.auto_resume,
            "waiting_since": self.waiting_since,
            "checkins": self.checkins,
            "max_tokens": self.max_tokens,
            "max_rounds": self.max_rounds,
            "blocked_reason": self.blocked_reason,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "last_verdict": self.last_verdict.as_json() if self.last_verdict else None,
        }

    @classmethod
    def from_json(cls, raw: object) -> GoalRecord | None:
        """Rebuild from stored metadata. Anything unreadable is no goal at all.

        A record that cannot be parsed must not become a *running* goal, so the
        failure direction is "no goal" rather than a default-constructed one.
        """

        if not isinstance(raw, dict):
            return None
        goal_id = raw.get("id")
        objective = raw.get("objective")
        if not isinstance(goal_id, str) or not goal_id:
            return None
        if not isinstance(objective, str) or not objective.strip():
            return None
        try:
            phase = GoalPhase(str(raw.get("phase")))
        except ValueError:
            return None

        def _int(key: str, default: int) -> int:
            value = raw.get(key)
            return value if isinstance(value, int) and value >= 0 else default

        blocked = raw.get("blocked_reason")
        return cls(
            id=goal_id,
            objective=objective,
            phase=phase,
            revision=_int("revision", 1),
            rounds=_int("rounds", 0),
            no_progress_rounds=_int("no_progress_rounds", 0),
            failed_evaluations=_int("failed_evaluations", 0),
            tokens_at_start=_int("tokens_at_start", 0),
            evaluator_tokens=_int("evaluator_tokens", 0),
            retries=_int("retries", 0),
            # Absent in records written before this field: those are goals
            # that were running when the Runtime stopped, and picking them
            # back up is the behaviour they should have had.
            auto_resume=bool(raw.get("auto_resume", True)),
            waiting_since=(str(raw["waiting_since"]) if raw.get("waiting_since") else None),
            checkins=_int("checkins", 0),
            max_tokens=(
                raw["max_tokens"]
                if isinstance(raw.get("max_tokens"), int) and raw["max_tokens"] > 0
                else None
            ),
            max_rounds=max(1, _int("max_rounds", DEFAULT_MAX_ROUNDS)),
            blocked_reason=blocked if isinstance(blocked, str) else None,
            created_at=str(raw.get("created_at") or ""),
            # A record written before the timer falls back to
            # `created_at`, which is the honest answer for a run
            # that was never separately timed.
            started_at=str(raw.get("started_at") or raw.get("created_at") or ""),
            ended_at=(str(raw["ended_at"]) if raw.get("ended_at") else None),
            last_verdict=GoalVerdict.from_json(raw.get("last_verdict")),
        )
