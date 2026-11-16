"""Denial budgets — the stop that ends a run instead of grading it forever.

An agent that keeps proposing blocked actions is either stuck or being steered
somewhere it should not go. Either way the answer is a human, not another
review: without a budget a compromised or confused run can keep probing until
something slips through, and each probe costs a model call.

Two independent limits, both from the auto-mode designs this follows:

* consecutive denials — a agent looping on the same blocked idea
* total denials in a session — slow, distributed probing that never trips the
  consecutive limit

Hitting either stops delegating: every later boundary goes to the human, and
the reason says which limit tripped.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

__all__ = ["DenialBudget", "BudgetState"]

BudgetState = Literal["ok", "exhausted"]


@dataclass
class DenialBudget:
    """Per-session denial counters.

    Held on the session, not globally: one chat exhausting its budget must not
    silence auto mode in another.
    """

    max_consecutive: int = 3
    max_total: int = 20

    consecutive: int = 0
    total: int = 0
    _tripped_by: str | None = field(default=None, repr=False)
    # How many total denials this session may spend before the total limit
    # trips. Starts at ``max_total`` and is extended by consent, so a user who
    # keeps saying "yes, I meant that" keeps delegating instead of being asked
    # about everything for the rest of the session.
    _total_allowance: int | None = field(default=None, repr=False)

    @property
    def total_allowance(self) -> int:
        return self.max_total if self._total_allowance is None else self._total_allowance

    def record_denial(self) -> None:
        self.consecutive += 1
        self.total += 1
        if self._tripped_by is None:
            if self.consecutive >= self.max_consecutive:
                self._tripped_by = "consecutive"
            elif self.total >= self.total_allowance:
                self._tripped_by = "total"

    def record_approval(self) -> None:
        """An approval breaks a denial streak but never refunds the total.

        The total is the session-wide probing signal; letting an approval
        decrement it would let an agent alternate allow/deny forever.
        """

        self.consecutive = 0

    def record_user_consent(self) -> None:
        """The user approved an action at the prompt — that is consent.

        Reached only after the budget has already been spent, so it also
        un-trips it. Otherwise a user who says "yes, I did mean that" is still
        prompted for everything afterwards: the budget would be punishing them
        for answering rather than the agent for probing. The running total is
        kept, so a session that keeps arriving here still runs out.
        """

        self.consecutive = 0
        if self._tripped_by is None:
            return
        if self.total >= self.total_allowance:
            # Un-tripping alone is not enough here: `total` is already at the
            # allowance, so the very next denial would trip it again and the
            # user would be back to approving every action. Extend the
            # allowance by a fresh budget instead -- consent buys the session
            # another full run, and a session that keeps arriving here still
            # runs out, which is what the limit is for.
            #
            # The test is on the total, not on `_tripped_by`: one denial can be
            # both the last of a streak and the last of the session, and
            # `record_denial` labels that "consecutive". Reading the label
            # would leave the allowance spent and re-trip on the next denial.
            self._total_allowance = self.total + self.max_total
        self._tripped_by = None

    @property
    def state(self) -> BudgetState:
        return "exhausted" if self._tripped_by is not None else "ok"

    @property
    def exhausted(self) -> bool:
        return self._tripped_by is not None

    def reason(self) -> str | None:
        if self._tripped_by == "consecutive":
            return (
                f"{self.consecutive} auto-review denials in a row — "
                "further actions need your approval."
            )
        if self._tripped_by == "total":
            return (
                f"{self.total} auto-review denials this session — "
                "further actions need your approval."
            )
        return None
