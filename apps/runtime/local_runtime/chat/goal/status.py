"""The goal as a client renders it.

Separated from the SessionManager because the shape of the payload is a pure
function of the record plus three facts the record cannot hold, and keeping it
here means the shape can be tested without a manager, a store or a chat.
"""

from __future__ import annotations

from typing import Any

from local_runtime.chat.goal.models import GoalRecord


def status_payload(
    record: GoalRecord,
    *,
    tokens_now: int,
    armed: bool,
    waiting_on_work: bool,
) -> dict[str, Any]:
    """The record as a client renders it, plus the computed facts.

    ``armed`` and ``runnable`` are not in the record and cannot be derived
    from it: armed is process-local, and runnable also depends on the budget.
    A client showing only ``phase`` would say a run was in progress for a goal
    restored from disk that is not running at all.

    ``tokens_spent`` is likewise computed, not stored: the record keeps the
    baseline it started from, so spend is whatever the chat has used since.
    The baseline itself is dropped -- on its own it says nothing a client can
    use, and showing it next to a spend invites reading one as the other.

    ``waiting_on_work`` says why nothing is happening, when nothing is
    happening. A round deferred for work in flight leaves the goal armed and
    active, so without it a client shows "working" for a run that will not
    take another turn until the user sends a message -- the agent looks busy
    while it is in fact waiting, which is the worse of the two to get wrong.
    """

    payload = dict(record.as_json())
    payload.pop("revision", None)
    payload.pop("tokens_at_start", None)
    payload["rounds_left"] = record.rounds_left
    payload["tokens_spent"] = record.tokens_spent(tokens_now)
    payload["elapsed_seconds"] = record.elapsed_seconds()
    # Both stamps go, for the same reason the token baseline does: the
    # duration is the fact, and a pair of timestamps beside it is an
    # invitation to compute it a second, different way.
    payload.pop("started_at", None)
    payload.pop("ended_at", None)
    payload["waiting_on_work"] = waiting_on_work
    payload["armed"] = armed
    payload["runnable"] = record.is_runnable and armed
    return payload
