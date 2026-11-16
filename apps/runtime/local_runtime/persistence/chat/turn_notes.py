"""Notes that tell the model what happened around its turns.

The conversation alone doesn't show that the user (or the app) stopped the
last turn, that it failed, or that background work started earlier is no
longer tracked. ``history_codec.load_for_agent`` derives these notes from
each turn's saved ``turn_meta`` and places them just before the user's next
message. They are never written to disk, so the chat UI never shows them.

Like every message the runtime itself adds to the conversation, the notes use
the runtime-context envelope (``prompts.runtime_context``): a
``<runtime_context kind="lifecycle">`` block of ``<info event="...">``
notices, which the system prompt explains. What the user did in the app, such
as resuming a turn, is a ``<user_action>`` instead: that one is a request.

The same module words the results recorded for tool calls a turn left
unfinished, so a stopped or failed turn says what actually happened to each.
"""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from local_runtime.prompts.runtime_context import render_runtime_context

# Tools that start work outliving the turn (dev servers, watchers, long
# builds), tracked by the chat's runtime session. A new tool that does the
# same belongs here, so the notes cover it.
BACKGROUND_TOOLS = frozenset({"run_in_background"})
# ``ask_user_question`` waits on the user through the approval mechanism.
QUESTION_TOOL = "ask_user_question"
# How a stopped turn is saved (``finish_reason``): ``user_stopped`` when the
# user stopped it, ``interrupted`` when the app did (it shut down, or lost its
# sign-in), so neither the chat nor the model blames the user for it.
STOPPED_FINISH_REASONS = frozenset({"user_stopped", "interrupted"})
# Turns the user can resume (``mode="continue"``): stopped, or cut off at the
# output limit. A failed turn is retried instead.
CONTINUABLE_FINISH_REASONS = STOPPED_FINISH_REASONS | {"length"}

_MAX_ERROR_CHARS = 400


def _info(event: str, text: str) -> ET.Element:
    """A lifecycle fact for the model, named by ``event``."""
    info = ET.Element("info", {"event": event})
    info.text = text
    return info


def lifecycle_context(notices: Sequence[ET.Element]) -> str:
    """The runtime-context block that carries lifecycle notices to the model."""
    return render_runtime_context("lifecycle", notices)


def format_duration(seconds: float) -> str:
    """``0.4s``, ``12s``, ``1m 5s``, ``2h 3m`` — short enough for one line."""
    if seconds < 10:
        return f"{max(seconds, 0):.1f}s"
    total = int(round(seconds))
    if total < 60:
        return f"{total}s"
    minutes, secs = divmod(total, 60)
    if minutes < 60:
        return f"{minutes}m {secs}s" if secs else f"{minutes}m"
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h {minutes}m" if minutes else f"{hours}h"


def turn_outcome_note(
    finish_reason: str | None,
    error: str | None = None,
    *,
    background_work: bool = False,
) -> ET.Element | None:
    """Why the previous turn ended early, or ``None`` when it finished."""
    if finish_reason in STOPPED_FINISH_REASONS:
        by_user = finish_reason == "user_stopped"
        body = (
            "The user stopped the previous turn before it finished."
            if by_user
            else "The previous turn was interrupted before it finished: the app "
            "stopped it (it shut down, or lost its connection or sign-in), not the user."
        )
        body += (
            " Anything still running was cancelled and may have partly run, so check "
            "the current state before repeating it."
        )
        if background_work:
            body += " Background work it started was not stopped."
        work = "stopped" if by_user else "interrupted"
        body += f" Answer the message below; resume the {work} work only if the user asks."
        return _info("turn_stopped" if by_user else "turn_interrupted", body)
    if finish_reason == "error":
        reason = " ".join((error or "").split())
        if len(reason) > _MAX_ERROR_CHARS:
            reason = reason[:_MAX_ERROR_CHARS].rstrip() + "…"
        cause = f"an error: {reason}" if reason else "an error"
        return _info(
            "turn_failed",
            f"The previous turn ended early because of {cause}. Its work may be "
            "incomplete, and anything that was running may have partly run; check "
            "the current state before relying on it.",
        )
    return None


def local_zone_name() -> str | None:
    """The IANA name of the runtime host's time zone (``Asia/Shanghai``), when
    it can be read: from ``TZ``, or the ``/etc/localtime`` link on macOS and
    Linux. It also tells the model roughly where the user is."""
    candidates = [os.environ.get("TZ", "").lstrip(":")]
    try:
        target = os.path.realpath("/etc/localtime")
    except OSError:
        target = ""
    if "zoneinfo/" in target:
        candidates.append(target.split("zoneinfo/", 1)[1])
    for name in candidates:
        if "/" not in name:
            continue
        try:
            ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError):
            continue
        return name
    return None


def current_time_note(
    now: datetime,
    away_seconds: float | None = None,
    zone: str | None = None,
) -> ET.Element:
    """The date and time a prompt was sent at, local to ``zone`` (an IANA
    name, which also says roughly where the user is) when known.

    ``away_seconds`` is set when the user came back after a while: the model
    then knows time has passed since the conversation went quiet.
    """
    offset = now.strftime("%z") or "+0000"
    where = f" in {zone}" if zone else ""
    text = (
        f"It is {now.strftime('%A')}, {now.day} {now.strftime('%B %Y')}, "
        f"{now.strftime('%H:%M')}{where} (UTC{offset[:3]}:{offset[3:]})."
    )
    if away_seconds is not None:
        text += f" The user is back after {format_duration(away_seconds)} away."
    return _info("current_time", text)


def turn_resumed_note() -> str:
    """The prompt a resumed turn goes on with (``mode="continue"``).

    It is saved as the turn's hidden prompt: the model reads it after the note
    on how the turn ended, and the chat never shows it. Resuming is the user's
    own request, so it is a ``<user_action>``, not an ``<info>`` notice.
    """
    action = ET.Element("user_action", {"event": "turn_resumed"})
    action.text = "The user resumed the turn. Carry on with it from where it stopped."
    return lifecycle_context([action])


def sent_while_working_note() -> ET.Element:
    """Before a prompt the user queued while a turn was running: it was
    written without the reply to the message before it, which may already
    cover it. A steered message is delivered inside the turn instead, with
    its own steering context."""
    return _info(
        "sent_while_working",
        "The user sent the message below while you were still working, before your "
        "reply to their previous message was finished. It may be about that work; "
        "check what your reply already covers before acting on it.",
    )


def scheduled_task_note(task: Mapping[str, Any]) -> ET.Element:
    """Before the instructions that start a run of a scheduled task.

    They read like any message the user sends, but the user wrote them when
    setting the task up. Worded for every way a run starts -- its schedule, a
    catch-up after the machine slept, or Run now with the user watching -- so
    it says nothing about which. ``task`` is what the scheduler saved with the
    prompt: its title and schedule.
    """
    title = task.get("title") or "Scheduled task"
    schedule = task.get("schedule")
    when = f" ({schedule})" if schedule else ""
    return _info(
        "scheduled_task",
        f'This is a run of the user\'s scheduled task "{title}"{when}. The message below is '
        "the task's instructions, written when the user set the task up, not a message they "
        "just typed. The user reads your final reply when the run is over. A question or an "
        "approval waits for the user, for up to an hour, before the run goes on without it.",
    )


def session_reset_note() -> ET.Element:
    return _info(
        "session_reset",
        "Background work started before this point, such as shells, dev servers, "
        "and watchers, is no longer tracked: the runtime restarted or the chat was "
        "reloaded. Its ids won't work and it won't be listed. A process may still "
        "be running; check (for example, whether its port is in use) before "
        "starting it again.",
    )


UnfinishedState = Literal["running", "not_started", "awaiting_approval"]


@dataclass(frozen=True)
class UnfinishedCall:
    """The result recorded for a tool call that never returned."""

    content: str
    outcome: Literal["failed", "denied"] = "denied"


# Read-path default: an older history, or a crash, where nothing says how the
# call ended.
UNKNOWN_UNFINISHED_CALL = UnfinishedCall(
    "No result: the turn ended before this call finished. If it had started, it "
    "may have partly run; check the current state before running it again."
)


def unfinished_call(
    *,
    finish_reason: str,
    state: UnfinishedState,
    tool_name: str,
    elapsed: float | None = None,
) -> UnfinishedCall:
    """Result for a call left unfinished by a turn that ended with ``finish_reason``.

    ``user_stopped`` and ``interrupted`` name who stopped the turn (the user,
    or the app); any other reason is a failure.
    """
    by_user = finish_reason == "user_stopped"
    stopper = "the user" if by_user else "the app" if finish_reason == "interrupted" else None
    if state == "running":
        took = f" after {format_duration(elapsed)}" if elapsed is not None else ""
        lead = (
            f"Stopped by {stopper}{took}, while still running."
            if stopper
            else f"Interrupted{took} because the turn failed."
        )
        return UnfinishedCall(
            f"{lead} It may have partly run; check the current state before running "
            "it again.",
            outcome="failed",
        )
    if state == "awaiting_approval":
        if tool_name == QUESTION_TOOL:
            if by_user:
                return UnfinishedCall("Not answered: the user stopped the turn instead of answering.")
            ended = f"{stopper} stopped the turn" if stopper else "the turn ended"
            return UnfinishedCall(f"Not answered: {ended} before the user answered.")
        if by_user:
            return UnfinishedCall("Not run: the user stopped the turn before approving this call.")
        ended = f"{stopper} stopped the turn" if stopper else "the turn ended"
        return UnfinishedCall(f"Not run: {ended} before this call was approved.")
    ended = f"{stopper} stopped the turn" if stopper else "the turn failed"
    return UnfinishedCall(f"Not run: {ended} before this call started.")
