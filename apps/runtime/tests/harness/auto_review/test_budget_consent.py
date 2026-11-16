"""Consent has to restore delegation, whichever limit tripped.

Issue #293 and the reports behind it: in "Approve for me" mode the prompt came
back for every action, with identical content, and approving it changed
nothing. One reporter put it exactly right -- "it didn't behave like this right
after the update, but it gradually turned into this state as we kept using it".

That gradual onset is the total limit filling up. `record_user_consent` only
cleared a *consecutive* trip, so once a session accumulated `max_total`
denials the budget stayed exhausted for the rest of that chat. Every later
action hit `reviewer.review`'s `if self.budget.exhausted` and went to the
human; the human approved; the budget was still exhausted; and round it went.

The module docstring already described the behaviour these tests pin -- "a user
who says 'yes, I did mean that' is still prompted for everything afterwards:
the budget would be punishing them for answering rather than the agent for
probing". The code only implemented it for one of the two limits.
"""

from __future__ import annotations

from local_runtime.harness.auto_review.budget import DenialBudget


def _spend_total(budget: DenialBudget) -> None:
    """Trip the *total* limit without ever tripping the consecutive one."""

    while not budget.exhausted:
        budget.record_denial()
        budget.record_approval()  # breaks the streak, keeps the total
    assert budget.reason() and "this session" in budget.reason()


def test_consent_restores_delegation_after_the_total_limit_trips() -> None:
    """The reported bug, in one assertion."""

    budget = DenialBudget()
    _spend_total(budget)
    assert budget.exhausted

    budget.record_user_consent()

    assert not budget.exhausted, (
        "approving at the prompt must hand control back to auto mode; "
        "otherwise every later action is escalated again"
    )


def test_consent_is_not_undone_by_the_very_next_denial() -> None:
    """Un-tripping alone was not enough.

    `total` is already at the allowance when consent arrives, so a fix that
    only cleared the flag would re-trip on the next denial and put the user
    straight back into approving everything.
    """

    budget = DenialBudget()
    _spend_total(budget)
    budget.record_user_consent()

    budget.record_denial()

    assert not budget.exhausted


def test_consent_still_restores_delegation_after_a_consecutive_trip() -> None:
    """The case that already worked, kept working."""

    budget = DenialBudget()
    for _ in range(budget.max_consecutive):
        budget.record_denial()
    assert budget.exhausted and "in a row" in (budget.reason() or "")

    budget.record_user_consent()

    assert not budget.exhausted


def test_a_session_that_keeps_probing_still_runs_out() -> None:
    """Consent buys another budget, not immunity.

    The limit exists to stop slow, distributed probing. If consent simply
    disabled it, one "allow" early in a session would switch the total budget
    off for good.
    """

    budget = DenialBudget()
    _spend_total(budget)
    budget.record_user_consent()

    for _ in range(budget.max_total):
        budget.record_denial()
        budget.record_approval()

    assert budget.exhausted, "a second full budget must still be spendable"


def test_the_running_total_is_never_refunded() -> None:
    """Consent extends the allowance; it does not erase the evidence."""

    budget = DenialBudget()
    _spend_total(budget)
    spent = budget.total

    budget.record_user_consent()

    assert budget.total == spent
    assert budget.total_allowance == spent + budget.max_total


def test_consent_after_a_denial_that_crosses_both_limits_at_once() -> None:
    """One denial can be both the 3rd in a row and the 20th of the session.

    ``record_denial`` tests consecutive first, so the trip is labelled
    "consecutive" even though the total is already at the allowance. Branching
    the consent on that label leaves the allowance untouched, and the next
    denial trips "total" immediately -- the user is asked again one action
    after being promised a fresh budget. Reported on !733.
    """

    budget = DenialBudget()

    # 17 denials that never streak: an approval after each resets consecutive.
    for _ in range(budget.max_total - 3):
        budget.record_denial()
        budget.record_approval()

    # Stack two, so the next one crosses the consecutive and total limits
    # on the same call.
    budget.record_denial()
    budget.record_denial()
    assert not budget.exhausted

    budget.record_denial()
    assert budget.exhausted
    assert budget.total == budget.max_total

    budget.record_user_consent()
    assert not budget.exhausted

    budget.record_denial()
    assert not budget.exhausted, (
        "consent promised another full run; the next denial must not re-trip"
    )


def test_consent_before_anything_trips_buys_no_extra_allowance() -> None:
    """Consent is a reply to a prompt, and a healthy budget raises none.

    Pins the early return: extending the allowance here would let an approval
    that was never asked for switch the session limit off, which is the one
    thing the total limit exists to prevent.
    """

    budget = DenialBudget()
    budget.record_user_consent()

    assert budget.total_allowance == budget.max_total

    for _ in range(budget.max_total):
        budget.record_denial()
        budget.record_approval()

    assert budget.exhausted, "a proactive consent must not disable the total limit"
