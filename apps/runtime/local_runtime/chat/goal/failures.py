"""What a failing turn does to the goal.

A turn does not raise when the model call fails -- the agent yields
``{"type": "error", ...}`` and returns, having already spent its own retries
and tried compaction. So without this the goal loop reads a failed turn as an
ordinary one: it evaluates a transcript whose last entry is an error, gets
``not_yet``, and starts another turn into the same wall. A model that is not in
the marketplace would repeat that for the whole round budget.

Claude Code splits the same problem in two. Failures the user has to fix clear
the goal, with a warning naming the cause, so nothing keeps running against
something only a person can resolve. Everything else leaves the goal set, to be
carried on by the next message.

Pure, so the decision can be tested without a turn, a model or a runtime.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from local_runtime.llm.retry_transport import NON_RETRYABLE_LLM_ERROR_TYPES

__all__ = ["FailureAction", "TurnFailure", "classify_turn_failure"]


class FailureAction(StrEnum):
    """What to do with the goal after a turn failed."""

    CLEAR = "clear"
    PAUSE = "pause"


# The user has to fix these before any further round could succeed, so the goal
# goes rather than sitting armed against them. Taken from the set the transport
# already treats as non-retryable, minus the one case that does not belong:
# `identity_required` is a sign-in, and the desktop app manages its own
# credentials, so access comes back without the user touching the goal. Claude
# Code makes exactly that exception for hosts that manage credentials.
_CLEARING_ERROR_TYPES = frozenset(NON_RETRYABLE_LLM_ERROR_TYPES - {"identity_required"})

# Error codes the agent stamps itself, rather than passing through from the
# gateway. A fallback that ran out of models is not going to find one next
# round.
_CLEARING_ERROR_CODES = frozenset({"model_fallback_failed"})

# Compaction is the runtime's own last resort for a context that will not fit.
# Once it has failed, another round sends the same oversized history again.
_CLEARING_PHRASES = (
    "context window exceeded and compaction",
    "not found in marketplace",
    "isn't available",
)


@dataclass(frozen=True)
class TurnFailure:
    """A failed turn, and what it means for the goal."""

    action: FailureAction
    reason: str

    @property
    def clears(self) -> bool:
        return self.action is FailureAction.CLEAR


def _text(event: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = event.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def classify_turn_failure(event: dict[str, Any] | None) -> TurnFailure | None:
    """``None`` for anything that is not a turn failure.

    Matching is by error type or code first, and only then by message text.
    The codes are what the gateway and the agent actually stamp; the phrases
    are a net for the cases that arrive as prose, and are deliberately narrow
    -- a phrase that matched loosely would clear goals over transient trouble,
    which is the expensive direction to be wrong in.
    """

    if not event or event.get("type") != "error":
        return None

    reason = _text(event, "error", "message") or "the turn failed"
    kind = _text(event, "error_type", "error_code").lower()
    if kind in _CLEARING_ERROR_TYPES or kind in _CLEARING_ERROR_CODES:
        return TurnFailure(FailureAction.CLEAR, reason)

    lowered = reason.lower()
    if any(phrase in lowered for phrase in _CLEARING_PHRASES):
        return TurnFailure(FailureAction.CLEAR, reason)

    # Everything else: a timeout, an overloaded upstream, a dropped connection,
    # a sign-in that the host will restore. The goal stays set and the next
    # message carries it on.
    return TurnFailure(FailureAction.PAUSE, reason)
