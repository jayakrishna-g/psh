"""Persisted JSONL history codec for agent replay and UI records.

Single source of truth for how chat history is read. The write side lives in
:class:`MessageStore`; the read sides delegate here so the live and replay
paths produce identical UI shapes.

Two read shapes:

- :func:`load_for_agent` — pydantic-ai ``ModelMessage`` history for the
  agent loop (``agent.run_stream_events(message_history=...)``). Uses
  ``ModelMessagesTypeAdapter`` (the pydantic-ai recommended path).
- :func:`load_for_ui` — one ``ChatMessageRecord`` per *turn*, matching the
  shape the renderer builds during streaming.

UI shape rules (matches Vercel-AI / AG-UI conventions — one UI message per
role per turn, multiple parts inside):

- A ``model_message`` line whose payload is a ``ModelRequest`` containing a
  ``UserPromptPart`` becomes one user record. Tool returns inside a
  ``ModelRequest`` are *not* user records — they're the assistant's prior
  tool round and get folded into the assistant record.
- Consecutive ``ModelResponse`` and ``ModelRequest(ToolReturnPart)`` lines
  followed by a ``turn_meta`` line collapse into **one** assistant record.
  The record's ``message_id`` comes from ``turn_meta.committed_msg_id`` (or
  the last model_message line as a fallback). ``content_parts`` /
  ``content`` / ``model_name`` / ``finish_reason`` come from
  ``turn_meta.ui``.
- A ``compaction`` line becomes a ``role=system`` record with
  ``metadata.kind = "compaction"``.
- A ``plan_saved`` line becomes a hidden ``role=plan`` state record carrying
  the saved plan's slug + content for the desktop Plan panel and review sheet.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import Any, TypedDict
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# pydantic-ai merges adjacent requests in a run's history when the run starts
# (merge_adjacent_messages does the same); load_for_agent merges them first, keeping
# steering provenance (normalize_model_history).
from pydantic_ai._agent_graph import _clean_message_history
from pydantic_ai.messages import (
    ModelMessage,
    ModelMessagesTypeAdapter,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from cairnly_sdk.chat.content_parts import ScratchRefPart

from local_runtime.persistence.chat.history_user_parts import (
    _first_text as _first_text,
)
from local_runtime.persistence.chat.history_user_parts import (
    _is_user_prompt as _is_user_prompt,
)
from local_runtime.persistence.chat.history_user_parts import (
    _part_text as _part_text,
)
from local_runtime.persistence.chat.history_user_parts import (
    _user_content_parts as _user_content_parts,
)
from local_runtime.persistence.chat.history_user_parts import (
    _user_image_parts as _user_image_parts,
)
from local_runtime.persistence.chat.steering_metadata import metadata_steering_entries
from local_runtime.persistence.chat.turn_notes import (
    BACKGROUND_TOOLS,
    CONTINUABLE_FINISH_REASONS,
    STOPPED_FINISH_REASONS,
    UNKNOWN_UNFINISHED_CALL,
    UnfinishedCall,
    current_time_note,
    lifecycle_context,
    scheduled_task_note,
    sent_while_working_note,
    session_reset_note,
    turn_outcome_note,
)
from local_runtime.prompts.runtime_context import render_runtime_context

_COMPACTION_NOTICE = (
    "The conversation before this point was compacted into the summary below. "
    "Treat it as the canonical record of earlier turns and continue the "
    "conversation from here. Details the summary leaves out are gone: if the "
    "user's next message is a short reply, such as \"yes\" or \"do it\", that "
    "depends on something the summary doesn't cover, ask what they mean instead "
    "of guessing."
)


def _compaction_context(
    summary: str,
    carried_context: str | None = None,
    previous_segment: str | None = None,
) -> str:
    """The runtime-context block a compacted history opens with: the summary,
    then any state the capabilities carried past it (``carried_context``, such
    as unfinished todos). The notice names the transcript segments the summary
    replaced (``previous_segment`` is the last of them), which the agent can
    still read (the system prompt says where)."""
    notice = ET.Element("info", {"event": "compacted"})
    notice.text = _COMPACTION_NOTICE
    if match := re.fullmatch(r"segment-(\d+)\.jsonl", previous_segment or ""):
        last = int(match.group(1))
        files = (
            "segment-000.jsonl"
            if last == 0
            else f"segment-000.jsonl to {previous_segment}"
        )
        notice.text += f" The full earlier conversation is still in this chat's transcript, {files}."
    body = ET.Element("summary")
    body.text = summary
    content = [notice, body]
    if carried_context:
        carried = ET.Element("carried_context")
        carried.text = carried_context
        content.append(carried)
    return render_runtime_context("compaction", content)

# Turns persisted by the stop/failure path (``ChatTurnPersistence._write_error_turn``).
_UNFINISHED_FINISH_REASONS = STOPPED_FINISH_REASONS | {"error"}


@dataclass(frozen=True)
class TurnContext:
    """What the runtime knows about the turn being started.

    ``load_for_agent`` compares it with the last saved turn to note a runtime
    session change just before the new prompt.
    """

    shell_session: str | None = None


def merge_adjacent_messages(messages: list[ModelMessage]) -> list[ModelMessage]:
    """Merge adjacent requests the way pydantic-ai does when a run starts.

    The runtime slices a turn's new messages out of the run's history by
    position. If the history it passes still had adjacent requests, the run
    would merge them and every position after them would shift by one.
    """
    return _clean_message_history(messages)


def seal_dangling_tool_calls(
    messages: list[ModelMessage],
    unfinished: Mapping[str, UnfinishedCall] | None = None,
) -> list[ModelMessage]:
    """Backfill a synthetic ``ToolReturnPart`` for any unmatched ``ToolCallPart``.

    A turn stopped or crashed while ``WAITING_FOR_APPROVAL`` leaves the history
    ending in a ``ModelResponse`` whose deferred tool calls never received a
    return; shipping that to the model 400s the next turn.

    The tool_use/tool_result invariant is *positional*: the returns for a
    ``ModelResponse``'s tool calls must live in the message immediately after it
    and follow the original call order. So we scan sequentially and merge any
    existing returns with ``denied`` returns for missing calls in that order.
    When no calls were answered, the synthetic returns are inserted as their own
    request before the following message. That keeps a mid-history danger (not
    just a trailing one) valid and is robust to reused tool_call ids, since
    matching is scoped to the immediately following request rather than a global
    set. The original tool call stays visible in the transcript. Idempotent — a
    balanced, correctly ordered history is a no-op.

    Used on both the write path (``chat_turns`` error/stopped persistence),
    where ``unfinished`` says how each call ended, and the read path
    (``load_for_agent``, so histories persisted by an older runtime self-heal on
    load), where nothing says and the result is worded for either case.
    """

    def sealed_return(call: ToolCallPart) -> ToolReturnPart:
        ending = (unfinished or {}).get(call.tool_call_id, UNKNOWN_UNFINISHED_CALL)
        return ToolReturnPart(
            tool_name=call.tool_name,
            content=ending.content,
            tool_call_id=call.tool_call_id,
            outcome=ending.outcome,
        )

    result: list[ModelMessage] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        result.append(message)
        if not isinstance(message, ModelResponse):
            index += 1
            continue
        calls = [part for part in message.parts if isinstance(part, ToolCallPart)]
        if not calls:
            index += 1
            continue
        # Returns (or retries) for these calls can only be in the next message.
        nxt = messages[index + 1] if index + 1 < len(messages) else None
        if isinstance(nxt, ModelRequest):
            used_part_indexes: set[int] = set()
            ordered_returns: list[ToolReturnPart | RetryPromptPart] = []

            for call in calls:
                matching_index = next(
                    (
                        part_index
                        for part_index, part in enumerate(nxt.parts)
                        if part_index not in used_part_indexes
                        and isinstance(part, ToolReturnPart | RetryPromptPart)
                        and part.tool_call_id == call.tool_call_id
                    ),
                    None,
                )
                if matching_index is not None:
                    used_part_indexes.add(matching_index)
                    matched = nxt.parts[matching_index]
                    assert isinstance(matched, ToolReturnPart | RetryPromptPart)
                    ordered_returns.append(matched)
                else:
                    ordered_returns.append(sealed_return(call))

            if used_part_indexes:
                remaining_parts = [
                    part
                    for part_index, part in enumerate(nxt.parts)
                    if part_index not in used_part_indexes
                ]
                reordered = [*ordered_returns, *remaining_parts]
                result.append(
                    nxt if reordered == list(nxt.parts) else replace(nxt, parts=reordered)
                )
                index += 2
                continue

        result.append(ModelRequest(parts=[sealed_return(call) for call in calls]))
        index += 1
    return result


def load_for_agent(
    lines: Iterable[dict[str, Any]],
    *,
    current: TurnContext | None = None,
    prompt_id: str | None = None,
) -> list[ModelMessage]:
    """Decode JSONL lines into pydantic-ai ``ModelMessage``s for the agent loop.

    A compaction summary becomes a synthetic ``ModelRequest`` at index 0;
    ``plan_saved`` lines are ignored. Each ``turn_meta`` line closes a turn:
    notes on how that turn ended, and on a runtime session change before the
    next one, go just before the next user message (``current`` describes
    the turn being started, which has no ``turn_meta`` yet). The compaction
    line stands in for the turns its summary replaced (``compaction_boundary``).
    Dangling tool calls are sealed, and adjacent requests are merged as
    pydantic-ai merges them.

    ``prompt_id`` is the prompt of a turn being started, which the run sends
    itself. Its line is left out before requests merge, so input before it
    that never got a reply (a steered message, a prompt whose turn failed)
    keeps its own place and provenance; the notes that go before it end the
    history, and the run's live prompt follows them.
    """
    lines = list(lines)
    metas = [line for line in lines if line.get("kind") == "turn_meta"]
    summary_prefix: list[ModelMessage] = []
    payloads: list[dict[str, Any]] = []
    # Notes before the prompt at each payload index, with that prompt's time.
    notes_before: dict[int, tuple[list[ET.Element], str | None]] = {}
    last_meta: dict[str, Any] | None = None
    metas_seen = 0
    # Background work started anywhere in the history, and by the turn being
    # read: a reset loses all of it, a stop leaves the stopped turn's running.
    background_work = False
    turn_background_work = False
    last_turn_background_work = False
    # When the last prompt was sent, and when the conversation last moved (a
    # prompt, a turn ending, a compaction): the current-time notice compares
    # the next prompt with them.
    last_prompt_at: str | None = None
    last_activity_at: str | None = None
    # The notes before ``prompt_id``, whose line is left out.
    trailing_notes: tuple[list[ET.Element], str | None] | None = None
    for line in lines:
        kind = line.get("kind")
        if kind == "compaction":
            last_activity_at = line.get("ts") or last_activity_at
            summary_prefix = [
                ModelRequest(
                    parts=[
                        UserPromptPart(
                            content=_compaction_context(
                                line.get("summary") or "",
                                line.get("carried_context"),
                                line.get("previous_segment"),
                            ),
                            **_dated(line.get("ts")),
                        )
                    ]
                )
            ]
            # The turns the summary replaced are in an older segment; the line
            # keeps what the notes after them need (``compaction_boundary``).
            background_work = bool(line.get("background_work"))
            turn_background_work = False
            if isinstance(last_turn := line.get("last_turn"), dict):
                last_meta = last_turn
                last_turn_background_work = bool(last_turn.get("background_work"))
        elif kind == "turn_meta":
            last_meta = line
            metas_seen += 1
            last_activity_at = line.get("ts") or last_activity_at
            last_turn_background_work, turn_background_work = turn_background_work, False
        elif kind == "model_message":
            payload = line["payload"]
            event = (line.get("ui") or {}).get("runtime_event")
            runtime_event = isinstance(event, dict) and event.get("audience") == "model"
            if runtime_event:
                payload = {**payload, "metadata": {**(payload.get("metadata") or {}), "runtime_user_prompts": []}}
            if _is_user_prompt(payload):
                notes: list[ET.Element] = []
                if last_meta is not None:
                    next_meta = metas[metas_seen] if metas_seen < len(metas) else None
                    notes = _notes_between_turns(
                        last_meta,
                        next_meta,
                        current,
                        background_work=background_work,
                        turn_background_work=last_turn_background_work,
                    )
                    last_meta = None
                # A runtime event (a task finished, waking the agent) is not the
                # user coming back: the time is for the user's own prompts.
                clock = None if runtime_event else _current_time(
                    line.get("ts"),
                    last_prompt_at,
                    last_activity_at,
                    zone=(line.get("ui") or {}).get("tz"),
                )
                if clock is not None:
                    notes.append(clock)
                scheduled_task = (line.get("ui") or {}).get("scheduled_task")
                if isinstance(scheduled_task, dict):
                    notes.append(scheduled_task_note(scheduled_task))
                # Queued while a turn ran (a task wakeup reuses the queue id).
                if not runtime_event and (line.get("ui") or {}).get("queue_id"):
                    notes.append(sent_while_working_note())
                if prompt_id is not None and line.get("id") == prompt_id:
                    # Sent live by the run; its notes end the history.
                    trailing_notes = (notes, line.get("ts")) if notes else None
                    continue
                if notes:
                    notes_before[len(payloads)] = (notes, line.get("ts"))
                if runtime_event:
                    last_activity_at = line.get("ts") or last_activity_at
                else:
                    last_prompt_at = last_activity_at = line.get("ts") or last_prompt_at
            if _calls_any(payload, BACKGROUND_TOOLS):
                background_work = turn_background_work = True
            payloads.append(payload)
    decoded = ModelMessagesTypeAdapter.validate_python(payloads) if payloads else []
    messages = list(summary_prefix)
    for index, message in enumerate(decoded):
        if index in notes_before:
            messages.append(_notes_request(*notes_before[index]))
        messages.append(message)
    if trailing_notes is not None:
        messages.append(_notes_request(*trailing_notes))
    return normalize_model_history(seal_dangling_tool_calls(messages))


def _notes_request(notes: list[ET.Element], sent_at: str | None) -> ModelRequest:
    """The runtime's notes before a prompt, as their own request.

    Dated like their prompt, so the same history loads the same; and
    model-only, like a runtime event: not the user's words to anything that
    asks who said what (auto review reads ``runtime_user_prompts``).
    """
    note = UserPromptPart(content=lifecycle_context(notes), **_dated(sent_at))
    return ModelRequest(parts=[note], metadata={"runtime_user_prompts": []})


def normalize_model_history(messages: list[ModelMessage]) -> list[ModelMessage]:
    """Preserve steering provenance when a run or resume merges requests."""
    # Pydantic-AI merges consecutive requests at run start and discards their
    # metadata. Normalize all request boundaries first, retaining provenance
    # and a stable history length for the turn persistence boundary. Interrupted
    # turns and carried compaction prompts can also leave consecutive requests.
    from local_runtime.chat.steering import steering_entries
    from local_runtime.harness.auto_review.context import user_prompts_from_run
    normalized: list[ModelMessage] = []
    for message in messages:
        previous = normalized[-1] if normalized else None
        if (isinstance(previous, ModelRequest) and isinstance(message, ModelRequest)
            and (not previous.instructions or not message.instructions or previous.instructions == message.instructions)):
            parts = [*previous.parts, *message.parts]
            parts.sort(key=lambda part: 0 if isinstance(part, ToolReturnPart | RetryPromptPart) else 1)
            metadata = {**(previous.metadata or {}), **(message.metadata or {})}
            metadata["runtime_user_prompts"] = [
                prompt["content"] for prompt in user_prompts_from_run([previous, message])
            ]
            entries = [*steering_entries(previous), *steering_entries(message)]
            if entries:
                metadata["runtime_steering"] = entries
            normalized[-1] = replace(message, parts=parts, instructions=previous.instructions or message.instructions, metadata=metadata)
        else:
            normalized.append(message)
    return normalized


def compaction_boundary(
    lines: Iterable[dict[str, Any]],
    *,
    carried: bool,
    background_work: bool = False,
) -> dict[str, Any]:
    """What a ``compaction`` line keeps of the segment its summary replaces.

    The notes before a prompt come from the turn before it and from whether
    background work was started (``load_for_agent``); after a rotation both are
    in the old segment. The line keeps ``background_work`` and, as
    ``last_turn``, the last turn's ending. A prompt carried into the new segment
    already went out with its notes, which the summary covers, so it gets no
    ``last_turn``. ``background_work`` is passed for a turn still running, whose
    calls aren't saved yet.
    """
    turn_background_work = False
    last_turn: dict[str, Any] | None = None
    for line in lines:
        kind = line.get("kind")
        if kind == "compaction":
            background_work = background_work or bool(line.get("background_work"))
            last_turn = line.get("last_turn") if isinstance(line.get("last_turn"), dict) else None
        elif kind == "turn_meta":
            ui = line.get("ui") or {}
            last_turn = {
                "shell_session": line.get("shell_session"),
                "ui": {key: ui[key] for key in ("finish_reason", "error") if ui.get(key)},
                "background_work": turn_background_work,
            }
            turn_background_work = False
        elif kind == "model_message" and _calls_any(line.get("payload") or {}, BACKGROUND_TOOLS):
            background_work = turn_background_work = True
    boundary: dict[str, Any] = {}
    if background_work:
        boundary["background_work"] = True
    if last_turn is not None and not carried:
        boundary["last_turn"] = last_turn
    return boundary


def starts_background_work(messages: Iterable[ModelMessage]) -> bool:
    """Whether ``messages`` call a tool that starts background work."""
    return any(
        isinstance(part, ToolCallPart) and part.tool_name in BACKGROUND_TOOLS
        for message in messages
        if isinstance(message, ModelResponse)
        for part in message.parts
    )


def _notes_between_turns(
    previous: dict[str, Any],
    following: dict[str, Any] | None,
    current: TurnContext | None,
    *,
    background_work: bool,
    turn_background_work: bool,
) -> list[ET.Element]:
    """Notes for the boundary after ``previous`` (a ``turn_meta`` line).

    ``following`` is the next turn's ``turn_meta``; without one, the next turn
    is the one being started and ``current`` describes it. A following turn is
    compared by the session its prompt went out with, as it was then.
    ``background_work`` says the history started background work before this
    point, ``turn_background_work`` that the previous turn itself did.
    """
    if following is not None:
        next_session = following.get("shell_session_started") or following.get("shell_session")
    else:
        next_session = current.shell_session if current is not None else None
    previous_session = previous.get("shell_session")
    session_reset = bool(
        background_work and previous_session and next_session and previous_session != next_session
    )
    ui = previous.get("ui") or {}
    notes: list[ET.Element] = []
    # An Element without children is falsy: compare with None.
    outcome = turn_outcome_note(
        ui.get("finish_reason"),
        ui.get("error"),
        background_work=turn_background_work and not session_reset,
    )
    if outcome is not None:
        notes.append(outcome)
    if session_reset:
        notes.append(session_reset_note())
    return notes


# A user who sends nothing for this long has been away: the next prompt says
# how long, with the time.
AWAY_SECONDS = 30 * 60


def _current_time(
    sent_at: str | None,
    last_prompt_at: str | None,
    last_activity_at: str | None,
    *,
    zone: str | None = None,
) -> ET.Element | None:
    """The current-time notice for a prompt sent at ``sent_at``, if it needs one.

    The system prompt has no date (it would change daily and miss the prompt
    cache), so the first prompt of the loaded history carries the time, as
    does a prompt on a new day or after the user was away. It is derived from
    saved timestamps and the time zone saved with the prompt (``zone``), so
    earlier history reads the same every time, wherever the user is now.
    """
    at = _parse_ts(sent_at)
    if at is None:
        return None
    tz = _zone(zone)
    previous = _parse_ts(last_prompt_at)
    since = _parse_ts(last_activity_at)
    away = (at - since).total_seconds() if since is not None else 0.0
    local = at.astimezone(tz)
    new_day = previous is not None and previous.astimezone(tz).date() != local.date()
    if previous is not None and not new_day and away < AWAY_SECONDS:
        return None
    return current_time_note(
        local,
        away if away >= AWAY_SECONDS else None,
        zone if tz is not None else None,
    )


def _zone(name: str | None) -> ZoneInfo | None:
    """The saved zone, or ``None`` to use the host's (e.g. older prompts)."""
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return None


class _Timestamp(TypedDict, total=False):
    timestamp: datetime


def _dated(value: str | None) -> _Timestamp:
    """``timestamp=`` for a part the runtime derives from a saved line, so the
    same history loads the same (``{}`` keeps pydantic-ai's default)."""
    parsed = _parse_ts(value)
    return {"timestamp": parsed} if parsed is not None else {}


def _parse_ts(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    # Saved timestamps are UTC; a naive one is read as UTC too.
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _calls_any(payload: dict[str, Any], tool_names: frozenset[str]) -> bool:
    if payload.get("kind") != "response":
        return False
    return any(
        isinstance(part, dict)
        and part.get("part_kind") == "tool-call"
        and part.get("tool_name") in tool_names
        for part in payload.get("parts") or []
    )


def load_for_ui(lines: Iterable[dict[str, Any]], *, chat_id: str) -> list[dict[str, Any]]:
    """Group JSONL lines into UI records — one per turn.

    Returns plain dicts in the ``ChatMessageRecord`` shape. The route handler
    validates them through Pydantic on the way out.
    """
    records: list[dict[str, Any]] = []
    pending_user: dict[str, Any] | None = None
    pending_assistant_msg_lines: list[dict[str, Any]] = []
    # The record a resumed turn continues (its hidden prompt names it): the
    # record the turn ends with next takes its place.
    continued: dict[str, Any] | None = None

    def emit_assistant(record: dict[str, Any]) -> None:
        nonlocal continued
        resumed, continued = continued, None
        if resumed is not None:
            for index in range(len(records) - 1, -1, -1):
                if records[index] is resumed:
                    records[index] = record
                    return
        records.append(record)

    def flush_assistant(
        turn_meta: dict[str, Any] | None = None,
    ) -> None:
        nonlocal pending_assistant_msg_lines
        meta = turn_meta or {}
        ui = meta.get("ui") or {}
        unfinished = ui.get("finish_reason") in _UNFINISHED_FINISH_REASONS
        if not pending_assistant_msg_lines:
            if not ui:
                return
            content = ui.get("content") or ui.get("error") or ""
            # A turn stopped before any output keeps its record, so the chat
            # still shows that it was stopped.
            if not content and not ui.get("content_parts") and not unfinished:
                return
            emit_assistant(
                {
                    "message_id": meta.get("committed_msg_id") or meta.get("id") or "",
                    "chat_id": chat_id,
                    "role": "assistant",
                    "content": content,
                    "metadata": ui.get("message_metadata") or {},
                    "content_parts": ui.get("content_parts"),
                    "service_name": ui.get("service_name"),
                    "model_name": ui.get("model_name"),
                    "finish_reason": ui.get("finish_reason"),
                    "error": ui.get("error"),
                    "paused_ms": ui.get("paused_ms"),
                    "usage": ui.get("usage"),
                    "request_params": ui.get("request_params"),
                    "created_at": meta.get("ts"),
                    "updated_at": meta.get("ts"),
                }
            )
            return
        committed_id = (
            meta.get("committed_msg_id") or pending_assistant_msg_lines[-1].get("id") or ""
        )
        last_line = pending_assistant_msg_lines[-1]
        completed_at = meta.get("ts") or last_line.get("ts")
        # A stopped or failed turn's UI content is authoritative even when
        # empty: its last model line may be a sealed tool result, or the note
        # older runtimes wrote for the model ("[The assistant stopped before
        # completing this turn…]"), not anything the assistant said.
        content = ui.get("content") or ("" if unfinished else _first_text(last_line)) or ""
        emit_assistant(
            {
                "message_id": committed_id,
                "chat_id": chat_id,
                "role": "assistant",
                "content": content,
                "metadata": ui.get("message_metadata") or {},
                "content_parts": ui.get("content_parts"),
                "service_name": ui.get("service_name"),
                "model_name": ui.get("model_name"),
                "finish_reason": ui.get("finish_reason"),
                "error": ui.get("error"),
                "paused_ms": ui.get("paused_ms"),
                "usage": ui.get("usage"),
                "request_params": ui.get("request_params"),
                "created_at": completed_at,
                "updated_at": completed_at,
            }
        )
        pending_assistant_msg_lines = []

    def flush_pending_user_record() -> None:
        nonlocal pending_user
        if pending_user is None:
            return
        records.append(pending_user)
        pending_user = None

    for line in lines:
        kind = line.get("kind")

        if kind == "compaction":
            flush_pending_user_record()
            flush_assistant()
            continued = None
            scratch_parts: list[dict[str, Any]] = []
            raw_scratch_refs = line.get("scratch_refs")
            if isinstance(raw_scratch_refs, list):
                for raw in raw_scratch_refs:
                    if not isinstance(raw, dict):
                        continue
                    try:
                        scratch_parts.append(
                            ScratchRefPart.model_validate(raw).model_dump(mode="python")
                        )
                    except Exception:
                        continue
            records.append(
                {
                    "message_id": line.get("id", ""),
                    "chat_id": chat_id,
                    "role": "system",
                    "content": f"[compacted] {line.get('summary', '')}",
                    "metadata": {
                        "kind": "compaction",
                        "summary": line.get("summary"),
                        "previous_segment": line.get("previous_segment"),
                        "tokens_summarized": line.get("tokens_summarized"),
                        "segment_seq": line.get("_segment_seq"),
                        "segment_is_active": line.get("_segment_is_active"),
                    },
                    "content_parts": scratch_parts or None,
                    "created_at": line.get("ts"),
                    "updated_at": line.get("ts"),
                }
            )
            continue

        if kind == "runtime_activity":
            flush_pending_user_record()
            records.append({**line["record"], "chat_id": chat_id})
            continue

        if kind == "model_switch":
            flush_pending_user_record()
            records.append({
                "message_id": line.get("id", ""), "chat_id": chat_id, "role": "status",
                "content": f"Switched model to {line.get('to_model', '')}",
                "metadata": {"kind": "model_switch", "from_model": line.get("from_model"), "to_model": line.get("to_model")},
                "content_parts": None, "created_at": line.get("ts"), "updated_at": line.get("ts"),
            })
            continue

        if kind == "plan_saved":
            flush_pending_user_record()
            # A plan save is emitted from inside write_plan/edit_plan before
            # the tool result. It is review state, not a turn boundary; keep
            # accumulating model messages so reload matches the live stream's
            # single assistant message for the whole turn.
            records.append(
                {
                    "message_id": line.get("id", ""),
                    "chat_id": chat_id,
                    "role": "plan",
                    "content": line.get("content", ""),
                    "metadata": {
                        "kind": "plan_saved",
                        **{key: line.get(key) for key in ("slug", "name", "harness_id")},
                    },
                    "content_parts": None,
                    "created_at": line.get("ts"),
                    "updated_at": line.get("ts"),
                }
            )
            continue

        if kind == "model_message":
            payload = line.get("payload") or {}
            entries = metadata_steering_entries(payload.get("metadata"))
            if entries:
                flush_pending_user_record()
                records.extend({**entry["record"], "chat_id": chat_id} for entry in entries if isinstance(entry.get("record"), dict))
                # A resumed request may also contain completed tool returns.
                # Project those into the assistant without exposing model XML.
                parts = [part for part in payload.get("parts", []) if part.get("part_kind") != "user-prompt"]
                if not parts:
                    continue
                payload = {**payload, "parts": parts}
                line = {**line, "payload": payload}
            if _is_user_prompt(payload):
                # New user turn — flush any open assistant buffer first
                # (no turn_meta arrived; happens if the segment was
                # written by an older runtime or interrupted).
                flush_assistant()
                flush_pending_user_record()
                if (resumed_id := continues(line)) is not None:
                    # A resumed turn's hidden prompt: no user record. Until the
                    # turn ends again, its record names what continues it, so a
                    # client joining the live stream can drop it.
                    continued = next(
                        (
                            record
                            for record in reversed(records)
                            if record.get("role") == "assistant"
                            and record.get("message_id") == resumed_id
                        ),
                        None,
                    )
                    if continued is not None:
                        continued["continued_by"] = line.get("id")
                    continue
                continued = None
                ui = line.get("ui") or {}
                event = ui.get("runtime_event")
                model_only = isinstance(event, dict) and event.get("audience") == "model"
                # User lines store UI metadata directly; accept the older
                # message_metadata wrapper used by imported histories too.
                user_metadata = ui.get("message_metadata") if "message_metadata" in ui else ui
                user_record: dict[str, Any] = {
                    "message_id": line.get("id", ""),
                    "chat_id": chat_id,
                    "role": "user",
                    "content": _first_text(line) or "",
                    "metadata": {**(user_metadata if isinstance(user_metadata, dict) else {}),
                                 **({"submission_id": ui["submission_id"]} if ui.get("submission_id") else {})},
                    "content_parts": _user_content_parts(payload, ui),
                    "created_at": line.get("ts"),
                    "updated_at": line.get("ts"),
                }
                if model_only:
                    user_record.update(
                        role="status",
                        content=str(event.get("summary") or "Runtime update."),
                        metadata={"kind": "runtime_event", "runtime_event": event},
                        content_parts=None,
                    )
                pending_user = user_record
            else:
                # Assistant-side line (ModelResponse parts or
                # ModelRequest with ToolReturnParts). Buffer it.
                # The pending user record was already valid — emit it now
                # so the assistant comes after it.
                flush_pending_user_record()
                pending_assistant_msg_lines.append(line)
            continue

        if kind == "turn_meta":
            flush_pending_user_record()
            flush_assistant(line)
            continue

        # Unknown kind — ignore (forward-compat).

    flush_pending_user_record()
    flush_assistant()
    return records


def continues(line: dict[str, Any]) -> str | None:
    """The record a resumed turn's hidden prompt continues (``mode="continue"``)."""
    ui = line.get("ui")
    resumed = ui.get("continues") if isinstance(ui, dict) else None
    return resumed if isinstance(resumed, str) and resumed else None


def starts_ui_turn(line: dict[str, Any]) -> bool:
    """Whether :func:`load_for_ui` starts a fresh turn at ``line``.

    At such a line every earlier record is complete and nothing earlier is
    looked up again: a user prompt flushes the open records, and a resumed
    turn only ever continues the newest record, which follows the newest
    prompt. So the records of the lines from here on are exactly the tail of
    the records of the whole history, which is what a history window relies on.
    """
    if line.get("kind") != "model_message":
        return False
    payload = line.get("payload") or {}
    return (
        not metadata_steering_entries(payload.get("metadata"))
        and _is_user_prompt(payload)
        and continues(line) is None
    )


# What load_for_ui reads from a model line beyond its id and timestamp: a user
# prompt, a text part (_first_text), or steering provenance. A compact line
# without any of these bytes yields the same records as a bare line, so
# readers may skip decoding it. Keep in step with _is_user_prompt and
# _first_text: tests/persistence/test_ui_window.py runs a line of every
# pydantic-ai part type through both reads and fails when a marker is missing.
UI_MODEL_LINE_MARKERS: tuple[bytes, ...] = (
    b'"part_kind":"user-prompt"',
    b'"part_kind":"text"',
    b'"runtime_steering"',
)


def bare_model_line(message_id: str, ts: str) -> dict[str, Any]:
    """A model line as :func:`load_for_ui` sees one without the markers."""
    return {"kind": "model_message", "id": message_id, "ts": ts, "payload": {"parts": []}}


@dataclass(frozen=True)
class ContinuableTurn:
    """The last turn, when the user can resume it (``mode="continue"``)."""

    # Its assistant record, as ``load_for_ui`` shows it.
    message_id: str
    # When it ended, and how long it had already been paused before that.
    ended_at: str | None
    paused_ms: int
    # The work it did, to restore before it goes on.
    messages: list[ModelMessage]


def continuable_turn(lines: Iterable[dict[str, Any]]) -> ContinuableTurn | None:
    """The last turn in ``lines``, when it ended early and nothing came after.

    A turn is resumable when it was stopped (by the user or the app) or cut off
    at the output limit (``CONTINUABLE_FINISH_REASONS``). A resume that never
    ended (the runtime stopped mid-way) leaves it resumable.
    """
    lines = list(lines)
    records = load_for_ui(lines, chat_id="")
    if not records:
        return None
    last = records[-1]
    if last.get("role") != "assistant" or last.get("finish_reason") not in CONTINUABLE_FINISH_REASONS:
        return None
    prompts = [
        index
        for index, line in enumerate(lines)
        if line.get("kind") == "model_message"
        and _is_user_prompt(line.get("payload") or {})
        and continues(line) is None
    ]
    if not prompts:
        return None
    payloads = [
        line["payload"]
        for line in lines[prompts[-1] + 1 :]
        if line.get("kind") == "model_message" and not _is_user_prompt(line.get("payload") or {})
    ]
    return ContinuableTurn(
        message_id=last["message_id"],
        ended_at=last.get("created_at"),
        paused_ms=int(last.get("paused_ms") or 0),
        messages=list(ModelMessagesTypeAdapter.validate_python(payloads)) if payloads else [],
    )
