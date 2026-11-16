"""What the evaluator is shown, and why that shape.

The evaluator calls no tools, so the transcript is the only evidence there is
-- and its shape decides which conditions can be judged at all. Three things
go in, and nothing else.

The user's earlier prompts, trimmed, for direction: a goal is usually a
refinement of what was already asked, and the evaluator reads better with that
than without it.

The reply's *final answer* rather than its working text. "Let me run the
tests" is work; what the model says after its last tool call is the answer.
This reuses ``suggestions.final_answer`` instead of re-deriving it, which also
inherits the case worth getting right: a reply that ends on work keeps its
last text.

And the turn's tool activity -- the part a goal needs that a suggestion does
not. "pytest exited 0" in prose is a claim; a ``tool result`` line showing it
is evidence. Without this channel the evaluator cannot tell work from a
promise of work, and a run can talk itself into being finished.

``latest_exchange`` returns None for a turn that errored or was stopped, so a
goal is never judged on a turn that did not finish -- a stopped turn is not
evidence of anything, least of all of success.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

from local_runtime.chat.side_calls import shorten, visible_text
from local_runtime.chat.suggestions import final_answer, latest_exchange

__all__ = [
    "ANSWER_LIMIT",
    "RESULT_LIMIT",
    "WORK_LIMIT",
    "WORK_LINES",
    "goal_evidence",
    "work_summary",
]

# The answer is what the condition is judged against, so it keeps the room.
ANSWER_LIMIT = 12_000
# Tool activity is evidence that work happened, not a transcript of it.
WORK_LIMIT = 2_000
WORK_LINES = 80
RESULT_LIMIT = 240


def _result_text(part: Mapping[str, Any]) -> str:
    """A tool result as text.

    ``ToolResultPart.result`` is the persisted field and it is typed ``Any``, so
    a dict or a list arrives as one. Reading ``content``/``text`` instead --
    which is what both this and the parallel implementation first did -- turns
    every real tool result into an empty line, which quietly empties the one
    evidence channel that distinguishes work from a claim about work.
    """

    value = part.get("result")
    if value is None:
        value = part.get("content") or part.get("text") or ""
    if not isinstance(value, str):
        try:
            value = json.dumps(value, default=str)
        except (TypeError, ValueError):
            value = str(value)
    return " ".join(value.split())


def work_summary(reply: Mapping[str, Any]) -> str:
    """The turn's tool activity, one bounded line per call and per result.

    Arguments are left out on purpose: they are the bulk of a tool call and
    they do not change a verdict. What a goal needs to know is that a command
    ran and what it said back.
    """

    lines: list[str] = []
    for part in reply.get("content_parts") or []:
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind == "tool-call":
            lines.append(f"tool call: {part.get('toolName') or part.get('tool_name') or 'tool'}")
        elif kind == "tool-result":
            lines.append(f"tool result: {shorten(_result_text(part), RESULT_LIMIT)}")
    if not lines:
        return ""
    return "\n".join(lines[:WORK_LINES])[:WORK_LIMIT]


def goal_evidence(records: Sequence[dict[str, Any]]) -> str:
    """The conversation as the evaluator sees it, or "" with nothing to judge.

    ``records`` are UI-history records, as ``load_for_ui`` returns them.
    """

    exchange = latest_exchange(records)
    if exchange is None:
        return ""
    answer = final_answer(exchange.reply)
    work = work_summary(exchange.reply)
    # A turn that produced neither an answer nor a tool call is nothing to
    # judge. A turn that produced only tool calls still is: an agent that ran
    # the tests and said nothing has still shown whether they pass.
    if not answer and not work:
        return ""
    sections: list[str] = []
    if exchange.earlier_prompts:
        sections.append(
            "Earlier prompts in this chat, oldest first:\n"
            + "\n".join(f"- {prompt}" for prompt in exchange.earlier_prompts)
        )
    sections.append(f"User:\n{visible_text(exchange.prompt)}")
    if answer:
        sections.append(f"Assistant's final answer:\n{answer[:ANSWER_LIMIT]}")
    if work:
        sections.append(f"Tool activity this turn:\n{work}")
    return "\n\n".join(sections)
