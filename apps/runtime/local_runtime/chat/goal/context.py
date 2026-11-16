"""Goal turns as runtime context.

A goal round is the Runtime talking, not the user, so every turn the loop
starts goes to the model the way other Runtime updates do (a task wakeup, a
steered message): a ``<runtime_context kind="goal">`` envelope on a turn whose
runtime event is for the model only. The envelope stays in the model's history,
so a long run keeps the condition in view through compaction, and the
transcript shows a status line instead of a message the user never typed.

The event's ``summary`` is that status line, so it is written for the user.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any
from xml.etree import ElementTree as ET

from local_runtime.chat.goal.models import GoalRecord
from local_runtime.chat.side_calls import shorten
from local_runtime.prompts.runtime_context import render_runtime_context

__all__ = [
    "GOAL_CONTEXT_KIND",
    "goal_compaction_focus",
    "goal_context",
    "goal_notice",
    "goal_runtime_event",
]

GOAL_CONTEXT_KIND = "goal"

# The status line carries the evaluator's reason, which can run to
# MAX_REASON_CHARS; the transcript only needs its start.
_SUMMARY_LIMIT = 200

_PREAMBLE = (
    "This is a goal-mode update from the Runtime, not a new message from the user. "
    "The user set the goal below; a separate check reads the transcript after each "
    "turn and decides whether it is met. "
)


def _element(tag: str, text: str, **attrs: str) -> ET.Element:
    element = ET.Element(tag, attrs)
    element.text = text
    return element


def goal_context(
    record: GoalRecord,
    guidance: str,
    *,
    remains: str | None = None,
    running: str | None = None,
) -> str:
    """The model's side of a goal turn: what to do, toward what, and why."""

    content = [
        _element("guidance", _PREAMBLE + guidance),
        # The turn being started: the user's own message is round 1, and
        # `rounds` counts the rounds judged before this one.
        _element(
            "goal",
            record.objective,
            round=str(record.rounds + 1),
            max_rounds=str(record.max_rounds),
        ),
    ]
    if remains:
        content.append(_element("what_remains", remains))
    if running:
        content.append(_element("running", running))
    return render_runtime_context(GOAL_CONTEXT_KIND, content)


def goal_runtime_event(
    summary: str,
    *,
    record: GoalRecord | None = None,
    step: str = "continue",
    instruction: str | None = None,
) -> dict[str, Any]:
    """The turn's runtime event: model-only, shown in the transcript.

    ``summary`` is the plain-text line. ``goal`` is what a client draws the
    round from -- the round being started, what kind of turn it is
    (``continue``, ``handover``, ``retry``, ``check_in``, ``resume``) and the
    instruction it carries -- so it can show "Round 4: ..." without parsing
    the summary.
    """

    flat = " ".join(summary.split())
    short = shorten(flat, _SUMMARY_LIMIT)
    event: dict[str, Any] = {
        "kind": GOAL_CONTEXT_KIND,
        "event_id": f"goal_{uuid.uuid4().hex}",
        "audience": "model",
        "summary": short if short == flat else f"{short}…",
    }
    if record is not None:
        event["goal"] = {
            "round": record.rounds + 1,
            "max_rounds": record.max_rounds,
            "step": step,
            "instruction": instruction or None,
        }
    return event


def goal_notice(content: str, **metadata: Any) -> dict[str, Any]:
    """A transcript line for what the loop decided between turns.

    A UI-only status record (the model never sees it): a round's verdict
    (``kind="goal_verdict"``), or a deferral, retry or failure
    (``kind="goal_notice"``). ``content`` is the plain-text fallback; a client
    builds its own label from ``metadata``.
    """

    now = datetime.now(UTC).isoformat()
    return {
        "message_id": f"goaln_{uuid.uuid4().hex[:16]}",
        "role": "status",
        "content": content,
        "metadata": metadata,
        "content_parts": None,
        "created_at": now,
        "updated_at": now,
    }


def goal_compaction_focus(record: GoalRecord) -> str:
    """What a compaction during a goal run must keep.

    The summary replaces the conversation the next rounds work from, and the
    summarizer's own prompt only says "the overall goal". Naming the condition,
    and what the last check said is left, keeps the summary on what the run
    needs: what is done, what is verified and how, what failed, what remains.
    """

    text = (
        "This conversation is a goal-mode run toward this completion condition: "
        f"{record.objective}\n"
        "Keep what has been done toward it, what is verified and how (the commands "
        "run and what they showed), what was tried and did not work, and what is "
        "still left. The goal-mode updates in the conversation come from the "
        "Runtime, not the user."
    )
    verdict = record.last_verdict
    # A failed check's reason is the evaluator's own error, not the run's state.
    if verdict is not None and verdict.reason and not verdict.failed:
        text += f"\nThe latest check of the condition said: {verdict.reason}"
    return text
