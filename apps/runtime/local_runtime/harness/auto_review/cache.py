"""Not asking the same question twice.

The reviewer runs at temperature 0, so an identical question has an identical
answer. A real session asks it repeatedly: an agent re-runs the test suite
after every edit, checks ``git status`` between steps, runs the linter until it
passes. On a measured 30-call debugging session, 16 reached the classifier and
only 5 were distinct commands — two thirds of the latency was re-deriving a
verdict already given.

What the key includes, and why each part has to be there:

* **tool and arguments** — the action itself.
* **the user's messages** — authorization comes from what the user asked for,
  so a new instruction must not inherit the previous one's verdict.
* **the payloads the command would run** — write-then-run means the same
  ``sh deploy.sh`` is a different act once the file changes underneath it.

What it deliberately excludes: the rolling list of prior tool calls. That grows
on every call, so including it would mean nothing ever hits the cache. The
trade is real and worth stating — a verdict can be reused even though the
session has moved on since it was given — but each action is still judged on
its own arguments and payload, and the safety floor runs unconditionally on
every call regardless of what this returns.

Caching does not touch the denial budget. The cache replaces the *model call*;
:meth:`AutoReviewer.review` still records every decision, so an agent looping
on a blocked action still exhausts its budget and still reaches the human.
"""

from __future__ import annotations

import hashlib
import json
from collections import OrderedDict
from typing import Any

from local_runtime.harness.auto_review.reviewer import ReviewOutcome

__all__ = ["ReviewCache"]

# Generous enough to cover a long session's distinct actions, small enough that
# a forgotten reviewer cannot hold meaningful memory.
_MAX_ENTRIES = 256


def _digest(value: Any) -> str:
    try:
        blob = json.dumps(value, sort_keys=True, default=str)
    except (TypeError, ValueError):
        blob = repr(value)
    return hashlib.sha256(blob.encode("utf-8", "replace")).hexdigest()[:32]


class ReviewCache:
    """Per-session memo of model-decided verdicts."""

    def __init__(self, max_entries: int = _MAX_ENTRIES) -> None:
        self._entries: OrderedDict[str, ReviewOutcome] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def key(
        self,
        tool_name: str,
        args: dict[str, Any] | None,
        user_messages: Any,
        payloads: Any = (),
        approvals: Any = (),
    ) -> str:
        """Everything the rendered prompt depends on, so a replay is only ever
        of a decision made on the same evidence.

        ``approvals`` is the reason this is not just the tool call: once the
        human approves something, the prompt gains a <user_already_approved>
        section, and a verdict reached *before* that section existed was reached
        without it. Leaving it out of the key replayed a pre-approval refusal
        onto a sibling action the user had effectively authorized -- the model
        never got to see the approval, and the user was asked again. Which is
        the whole complaint behind #293.
        """

        return "|".join(
            (
                tool_name,
                _digest(args or {}),
                _digest(list(user_messages or ())),
                _digest(list(payloads or ())),
                _digest(list(approvals or ())),
            )
        )

    def get(self, key: str) -> ReviewOutcome | None:
        outcome = self._entries.get(key)
        if outcome is None:
            self.misses += 1
            return None
        self._entries.move_to_end(key)
        self.hits += 1
        # `decided_by` is rewritten so the audit log distinguishes a fresh
        # judgement from a reused one — otherwise the record would claim a
        # model was consulted when it was not.
        return ReviewOutcome(
            outcome.blocked,
            outcome.reason,
            outcome.category,
            f"{outcome.decided_by}-cached",
            outcome.prompt_version,
        )

    def put(self, key: str, outcome: ReviewOutcome) -> None:
        # Never memoize a failure. "The provider timed out" is a fact about one
        # moment, and caching it would keep blocking long after it recovered.
        if outcome.decided_by in ("error", "no-model", "budget", "config"):
            return
        self._entries[key] = outcome
        self._entries.move_to_end(key)
        while len(self._entries) > _MAX_ENTRIES:
            self._entries.popitem(last=False)

    def stats(self) -> dict[str, int]:
        return {"hits": self.hits, "misses": self.misses, "entries": len(self._entries)}
