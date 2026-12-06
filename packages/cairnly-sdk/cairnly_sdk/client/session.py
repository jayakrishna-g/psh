"""Server-side stream session state, reducer, and store interface.

Tracks the in-flight assistant turn for a single chat so that:
- Every emitted event carries a monotonic ``seq`` for client-side dedupe.
- A reconnecting client can receive a snapshot of the current turn state
  instead of replaying every prior delta.

The ``StreamSessionStore`` protocol decouples persistence strategy:
- ``InMemoryStreamSessionStore`` for single-process callers, with bounded
  short-lived terminal snapshots for reconnect recovery.
- Runtime-specific persistent stores can provide restart recovery.
- ``FileStreamSessionStore`` for callers that explicitly need restart recovery.
- ``RedisStreamSessionStore`` for the BFF (multi-replica, Redis HSET/HGET).
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
import uuid
from collections.abc import Callable
from copy import deepcopy
from enum import Enum
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from cachetools import TTLCache  # type: ignore[import-untyped]
from pydantic import BaseModel, Field

from cairnly_sdk.client.subagents import apply_subagent_event

# ---------------------------------------------------------------------------
# Stream session state
# ---------------------------------------------------------------------------


class StreamStatus(str, Enum):  # noqa: UP042
    streaming = "streaming"
    tool_calling = "tool_calling"
    eliciting = "eliciting"
    # A turn parked awaiting the client for a deferred approval / external call.
    awaiting_client = "awaiting_client"
    done = "done"
    error = "error"


class PendingInteractionKind(str, Enum):  # noqa: UP042
    """What a suspended turn is awaiting from the client."""

    approval = "approval"
    external_call = "external_call"
    elicitation = "elicitation"


class PendingInteraction(BaseModel):
    """One "turn suspended awaiting the client" state — the unified model behind
    deferred approvals, deferred external calls, and MCP elicitation. Carried by
    both transports (the live resume snapshot and the durable ``get_chat``
    record) so the client re-renders the pending UI on reconnect *and* restart."""

    kind: PendingInteractionKind
    request_id: str | None = None
    # Populated for approval / external_call — the tool calls the client renders
    # and decides on. Kept top-level (not nested in ``payload``) so every
    # transport — live event, resume snapshot, and get_chat record — exposes it
    # identically to the client.
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    # Populated for elicitation — the elicitation request dict.
    payload: dict[str, Any] = Field(default_factory=dict)


class StreamSessionState(BaseModel):
    """Snapshot of the current in-flight assistant turn."""

    stream_id: str = Field(default_factory=lambda: uuid.uuid4().hex)
    chat_id: str
    submission_id: str | None = None
    submission_payload_hash: str | None = None
    # Original prompt mutation mode. Internal restart metadata; snapshots do
    # not expose it because the client already owns the submitted prompt.
    mode: str = "append"
    seq: int = 0
    status: StreamStatus = StreamStatus.streaming
    assistant_content: str = ""
    assistant_parts: list[dict[str, Any]] = Field(default_factory=list)
    compactions: list[dict[str, Any]] = Field(default_factory=list)
    last_usage: dict[str, int] | None = None
    last_context_usage: dict[str, Any] | None = None
    model_switches: list[dict[str, Any]] = Field(default_factory=list)
    recovery_status: dict[str, Any] | None = None
    active_auto_reviews: dict[str, str] = Field(default_factory=dict)
    sub_agent_tasks: dict[str, dict[str, Any]] = Field(default_factory=dict)
    pending_deferred: PendingInteraction | None = None
    # A queued prompt that has crossed the durable user-message boundary for
    # this stream. Kept in the snapshot so a reconnect that missed the
    # prompt_started event can reconstruct the user turn.
    active_queue_item: dict[str, Any] | None = None
    error: str | None = None
    error_code: str | None = None
    prompt_committed: bool = False
    user_message_id: str | None = None
    created_at: float = Field(default_factory=time.time)


# ---------------------------------------------------------------------------
# Pure reducer
# ---------------------------------------------------------------------------


# A tool call reaches this reducer under two spellings. A live event writes
# `type: "tool_call"` with `id` and a `state`; a part restored from a
# committed message writes `type: "tool-call"` with `toolCallId` and no state
# at all. `model_request_reset` and `committed_message` both replace the part
# list with the restored shape, so keying on the live spelling alone made
# every tool call invisible from that point on.
_IN_FLIGHT_STATES = frozenset({"started", "running"})


def _is_tool_call_part(part: dict[str, Any]) -> bool:
    return str(part.get("type") or "").replace("_", "-") == "tool-call"


def _part_call_id(part: dict[str, Any]) -> Any:
    return part.get("id") or part.get("toolCallId")


def _part_is_in_flight(part: dict[str, Any]) -> bool:
    """Only a part that says it is running is running.

    A restored part carries no state, and it came from a message that was
    committed, so its call is long finished. Treating a missing state as
    in-flight would hold a form open for the rest of the turn.
    """

    return part.get("state") in _IN_FLIGHT_STATES


def _in_flight_tool_calls(state: StreamSessionState) -> list[dict[str, Any]]:
    """The tool calls this turn has started and not yet finished."""

    return [
        {
            "tool_call_id": _part_call_id(part),
            "tool_name": part.get("name") or part.get("toolName"),
        }
        for part in state.assistant_parts
        if _is_tool_call_part(part) and _part_is_in_flight(part)
    ]


def _elicitation_is_answered(state: StreamSessionState, resolved_call_id: Any) -> bool:
    """Whether the form's own tool has now finished.

    No event says a form was answered -- `elicitation_response` is a message
    the client sends, not something the reducer sees -- so the form's lifetime
    is read from the tool that raised it. It was raised *by* one of the calls
    in flight at the time, which is why those are recorded with it, and it
    cannot outlive all of them: once the last has returned, whichever one
    owned the form is done with it.

    Conservative on purpose. With parallel calls this holds the form until the
    slowest sibling returns, which keeps a live form a little too long rather
    than dropping one that is still on screen.
    """

    pending = state.pending_deferred
    if pending is None:
        return False
    owners = {
        call.get("tool_call_id")
        for call in pending.tool_calls
        if call.get("tool_call_id") is not None
    }
    if not owners:
        # Raised with nothing in flight, so there is no owner to wait on.
        # Those clear on a terminal event, as they always did.
        return False
    owned = [
        part
        for part in state.assistant_parts
        if _is_tool_call_part(part) and _part_call_id(part) in owners
    ]
    if not any("state" in part for part in owned):
        # A reset or a committed message replaces the part list with the
        # persisted shape, which carries no `state` at all -- and an empty
        # list replaces it with nothing. "None of them is running" then says
        # nothing about whether they finished, so reading it as "all done"
        # let the first sibling result drop a form still on screen. Hold it
        # instead, and let a terminal event clear it, exactly as one raised
        # with nothing in flight is held.
        return False
    outstanding = {
        _part_call_id(part) for part in owned if _part_is_in_flight(part)
    }
    outstanding.discard(resolved_call_id)
    return not outstanding


def apply_event(
    state: StreamSessionState,
    event_type: str,
    data: dict[str, Any],
) -> StreamSessionState:
    """Apply a single wire event to *state* (mutates in place) and bump ``seq``.

    Returns the same *state* object for chaining convenience.
    """
    state.seq += 1
    if event_type == "sub_agent_event":
        apply_subagent_event(state.sub_agent_tasks, data)
    if event_type == "auto_review":
        review_id = data.get("review_id")
        if isinstance(review_id, str) and review_id:
            if data.get("phase") == "started":
                state.active_auto_reviews[review_id] = str(data.get("tool_name") or "tool")
            elif data.get("phase") == "finished":
                state.active_auto_reviews.pop(review_id, None)
    elif event_type in {"done", "error"}:
        state.active_auto_reviews.clear()

    if event_type == 'status':
        status = data.get('status')
        if status == 'model_switched' and data.get('switch_id'):
            if not any(item.get('switch_id') == data['switch_id'] for item in state.model_switches):
                state.model_switches.append({key: data[key] for key in ('switch_id', 'from_model', 'to_model', 'message') if key in data})
        if status in {'waiting_for_connection', 'waiting_for_rate_limit', 'llm_retrying', 'llm_retry_exhausted', 'switching_model'}:
            state.recovery_status = {
                key: deepcopy(data[key]) for key in
                ('status', 'message', 'retry_attempt', 'max_retries', 'wait_seconds', 'from_model', 'to_model',
                 'resume_at', 'rate_limits') if key in data
            }
        elif status != 'processing':
            state.recovery_status = None
    elif event_type in {'text_delta', 'reasoning_delta', 'tool_call', 'tool_call_args_delta',
                        'tool_result', 'tool_error', 'usage', 'committed_message', 'done', 'error'}:
        state.recovery_status = None

    def _capture_context_usage(
        payload: dict[str, Any],
        *,
        allow_zero: bool = True,
    ) -> None:
        value = payload.get("context_tokens_estimate")
        if value is None:
            return
        try:
            tokens = int(value)
        except (TypeError, ValueError):
            return
        if tokens < 0 or (tokens == 0 and not allow_zero):
            return
        if tokens == 0:
            existing = state.last_context_usage or {}
            try:
                existing_tokens = int(existing.get("context_tokens_estimate") or 0)
            except (TypeError, ValueError):
                existing_tokens = 0
            if existing_tokens > 0:
                return
        usage: dict[str, Any] = {"context_tokens_estimate": tokens}
        for key in ("context_window",):
            raw = payload.get(key)
            if raw is None:
                continue
            try:
                usage[key] = int(raw)
            except (TypeError, ValueError):
                continue
        for key in ("context_fraction", "compact_threshold"):
            raw = payload.get(key)
            if raw is None:
                continue
            try:
                usage[key] = float(raw)
            except (TypeError, ValueError):
                continue
        if isinstance(payload.get("will_compact"), bool):
            usage["will_compact"] = payload["will_compact"]
        for key in ("source", "llm_id", "harness_mode"):
            raw = payload.get(key)
            if raw is not None:
                usage[key] = str(raw)
        state.last_context_usage = usage

    # A resolved/terminated turn is no longer awaiting the client — clear the
    # pending deferred interaction (fixes the pre-existing elicitation leak,
    # where it was never cleared). Terminal events always clear; a tool result
    # clears ONLY the interaction it resolves — with parallel tool calls, a
    # sibling tool finishing must not wipe a still-pending interaction.
    if event_type in ("done", "error"):
        state.pending_deferred = None
    elif (
        event_type in ("tool_result", "tool_error")
        and state.pending_deferred is not None
    ):
        pending = state.pending_deferred
        if pending.kind in (
            PendingInteractionKind.approval,
            PendingInteractionKind.external_call,
        ):
            pending_ids = {
                call.get("tool_call_id") for call in pending.tool_calls
            }
            if data.get("call_id") in pending_ids:
                state.pending_deferred = None
        elif pending.kind is PendingInteractionKind.elicitation:
            # A form names no call of its own, so it is cleared when the tool
            # that raised it finishes -- see `_elicitation_is_answered`. It
            # used to clear only on a terminal event, which left an answered
            # form on the row for the rest of the turn; with the status now
            # following the interaction, that stale pair told a restart the
            # dead turn was still answerable, which is issue #357 again from
            # the other side. A sibling's result still does not drop it.
            if _elicitation_is_answered(state, data.get("call_id")):
                state.pending_deferred = None
        # elicitation: no call_id linkage exists, and a sibling's result must
        # not drop a live form — it clears on terminal events or when a new
        # interaction replaces it.

    if event_type == "model_request_reset":
        state.assistant_content = data["content"]
        state.assistant_parts = deepcopy(data["content_parts"])
        # The turn has resumed past whatever it was waiting for and is asking
        # the model again, so nothing is awaiting the client any more. Left
        # set, the interaction outlives its own answer: an approval resolved
        # on the rebuild-and-resume path kept `pending_deferred` naming it,
        # and a restart then read that as "still resumable" and never bounded
        # the stream (issue #357).
        #
        # A form is the exception, because this event has two sources. The
        # resume path emits it, and so does a retry or rate-limit rollback,
        # which re-asks the model with the form still on screen. Dropping it
        # there would destroy the only durable record of that form, which is
        # the loss the status guard below exists to prevent.
        if (
            state.pending_deferred is not None
            and state.pending_deferred.kind is not PendingInteractionKind.elicitation
        ):
            state.pending_deferred = None
        # And the status says so only if nothing is left waiting on the user.
        # A rollback re-asks the model with the form still on screen, and
        # saying `streaming` there would hand a restart the same wrong answer
        # from the other direction: a live form, bounded.
        if state.pending_deferred is None:
            state.status = StreamStatus.streaming

    elif event_type == "text_delta":
        text = data.get("text", "")
        state.assistant_content += text
        # Append to the last streamed text part or start a new one. A part
        # without `content` came from a committed message (persisted parts
        # spell it `text`), so it is not one this stream is still writing.
        last = state.assistant_parts[-1] if state.assistant_parts else None
        if last is not None and last.get("type") == "text" and "content" in last:
            last["content"] += text
        else:
            state.assistant_parts.append({"type": "text", "content": text})

    elif event_type == "reasoning_delta":
        text = data.get("text", "")
        last = state.assistant_parts[-1] if state.assistant_parts else None
        if last is not None and last.get("type") == "reasoning" and "content" in last:
            last["content"] += text
        else:
            state.assistant_parts.append({"type": "reasoning", "content": text})

    elif event_type == "tool_call":
        state.status = StreamStatus.tool_calling
        state.assistant_parts.append(
            {
                "type": "tool_call",
                "id": data.get("call_id"),
                "name": data.get("name"),
                "args": data.get("arguments", ""),
                "state": "started",
            }
        )

    elif event_type == "tool_call_args_delta":
        call_id = data.get("call_id")
        for part in reversed(state.assistant_parts):
            if part.get("type") == "tool_call" and part.get("id") == call_id:
                part["args"] = part.get("args", "") + data.get("arguments", "")
                part["state"] = "running"
                break

    elif event_type == "tool_result":
        call_id = data.get("call_id")
        tool_result_part: dict[str, Any] = {
            "type": "tool_result",
            "id": call_id,
            "name": data.get("name"),
            "output": data.get("output"),
            "isError": False,
        }
        mcp_app = data.get("mcp_app")
        if data.get("shell_id"):
            tool_result_part["shell_id"] = data["shell_id"]
        if isinstance(mcp_app, dict) and mcp_app:
            tool_result_part["mcp_app"] = mcp_app
        state.assistant_parts.append(tool_result_part)
        # Mark the matching tool_call as completed.
        for part in reversed(state.assistant_parts):
            if part.get("type") == "tool_call" and part.get("id") == call_id:
                part["state"] = "completed"
                break
        # A sibling tool finishing does not un-park the turn. The clearing
        # block above has already dropped the interaction if *this* result
        # answered it, so anything still set here is a question the user has
        # not answered -- the form or the approval is still on screen, and
        # overwriting the status would be the only record of that going away.
        # `_can_resume_after_restart` reads the status to decide whether a
        # stream left by a dead process is still answerable, so the status has
        # to stay true while an interaction is pending (issue #357).
        #
        # "Is anything pending" is the whole test, and the same one the
        # `model_request_reset` branch above applies. Asking it per *kind*
        # instead gave one question two answers: an approval always held,
        # including one naming no tool call -- which no result can clear, so
        # the hold outlived anything that could end it -- while a form held
        # only when it named owners, so an ownerless one let the next
        # sibling's result overwrite the status with the form still on screen,
        # and a restart then bounded a stream the user could still answer.
        # Nothing is pinned by holding: an interaction no result can resolve is
        # cleared by `done` or `error`, which always arrive.
        if state.pending_deferred is None:
            state.status = StreamStatus.streaming

    elif event_type == "tool_error":
        call_id = data.get("call_id")
        state.assistant_parts.append(
            {
                "type": "tool_result",
                "id": call_id,
                "name": data.get("name"),
                "output": data.get("error"),
                "isError": True,
            }
        )
        for part in reversed(state.assistant_parts):
            if part.get("type") == "tool_call" and part.get("id") == call_id:
                part["state"] = "error"
                break
        # A sibling tool finishing does not un-park the turn. The clearing
        # block above has already dropped the interaction if *this* result
        # answered it, so anything still set here is a question the user has
        # not answered -- the form or the approval is still on screen, and
        # overwriting the status would be the only record of that going away.
        # `_can_resume_after_restart` reads the status to decide whether a
        # stream left by a dead process is still answerable, so the status has
        # to stay true while an interaction is pending (issue #357).
        #
        # "Is anything pending" is the whole test, and the same one the
        # `model_request_reset` branch above applies. Asking it per *kind*
        # instead gave one question two answers: an approval always held,
        # including one naming no tool call -- which no result can clear, so
        # the hold outlived anything that could end it -- while a form held
        # only when it named owners, so an ownerless one let the next
        # sibling's result overwrite the status with the form still on screen,
        # and a restart then bounded a stream the user could still answer.
        # Nothing is pinned by holding: an interaction no result can resolve is
        # cleared by `done` or `error`, which always arrive.
        if state.pending_deferred is None:
            state.status = StreamStatus.streaming

    elif event_type == "approval_request":
        state.pending_deferred = PendingInteraction(
            kind=PendingInteractionKind.approval,
            request_id=data.get("request_id"),
            tool_calls=data.get("tool_calls", []),
        )
        state.status = StreamStatus.awaiting_client

    elif event_type == "external_call_request":
        # Forward-compat: DeferredToolRequests.calls is not emitted today.
        state.pending_deferred = PendingInteraction(
            kind=PendingInteractionKind.external_call,
            request_id=data.get("request_id"),
            tool_calls=data.get("tool_calls", []),
        )
        state.status = StreamStatus.awaiting_client

    elif event_type == "elicitation_request":
        state.pending_deferred = PendingInteraction(
            kind=PendingInteractionKind.elicitation,
            request_id=data.get("elicitation_id"),
            # The calls in flight right now. One of them raised this form, and
            # recording them is what lets it clear when its own tool finishes
            # instead of surviving to the end of the turn.
            tool_calls=_in_flight_tool_calls(state),
            payload=data,
        )
        state.status = StreamStatus.eliciting

    elif event_type == "committed_message":
        # The server has persisted the assistant message — replace
        # accumulated state with the committed payload.
        msg = data.get("message")
        if msg and isinstance(msg, dict):
            state.assistant_content = msg.get("content", state.assistant_content)
            parts = msg.get("content_parts")
            if parts and isinstance(parts, list):
                state.assistant_parts = parts

    elif event_type == "prompt_committed":
        event_submission_id = data.get("submission_id")
        # A commit is authoritative only for the submission that owns this
        # stream.  Ignoring a mismatched late event prevents an earlier turn
        # from clearing a newer retained composer draft.
        if (
            isinstance(event_submission_id, str)
            and event_submission_id == state.submission_id
        ):
            user_message_id = data.get("user_message_id")
            if isinstance(user_message_id, str) and user_message_id:
                if state.prompt_committed and user_message_id != state.user_message_id:
                    # A later turn in the same stream (goal mode runs several).
                    # The earlier reply is already persisted; the snapshot
                    # carries only the one now in progress.
                    state.assistant_content = ""
                    state.assistant_parts = []
                state.prompt_committed = True
                state.user_message_id = user_message_id

    elif event_type == "compaction":
        compaction: dict[str, Any] = {}
        summary = data.get("summary")
        if summary is not None:
            compaction["summary"] = str(summary)
        for key in (
            "tokens_summarized",
            "segment_seq",
            "context_tokens_estimate",
            "context_window",
        ):
            value = data.get(key)
            if value is None:
                continue
            try:
                compaction[key] = int(value)
            except (TypeError, ValueError):
                continue
        if compaction:
            state.compactions.append(compaction)
        _capture_context_usage(data, allow_zero=False)

    elif event_type == "usage":
        usage: dict[str, int] = {}
        for key in ("input_tokens", "output_tokens", "total_tokens"):
            value = data.get(key)
            if value is None:
                continue
            try:
                usage[key] = int(value)
            except (TypeError, ValueError):
                continue
        if usage:
            state.last_usage = usage

    elif event_type == "context_usage":
        _capture_context_usage(data)

    elif event_type == "compaction_finished":
        _capture_context_usage(data, allow_zero=False)

    elif event_type == "done":
        state.status = StreamStatus.done

    elif event_type == "error":
        state.status = StreamStatus.error
        state.error = data.get("error")
        code = data.get("code")
        state.error_code = code if isinstance(code, str) else None

    elif event_type == "status":
        # Status messages are informational; no state mutation needed
        # beyond the seq bump above.
        pass

    return state


def state_to_snapshot(state: StreamSessionState) -> dict[str, Any]:
    """Serialize *state* to a ``StreamSnapshotMessage``-compatible dict."""
    return {
        "type": "stream_snapshot",
        "chat_id": state.chat_id,
        "stream_id": state.stream_id,
        "submission_id": state.submission_id,
        "seq": state.seq,
        "status": state.status.value,
        "assistant_content": state.assistant_content,
        "assistant_parts": state.assistant_parts,
        "compactions": state.compactions,
        "last_usage": state.last_usage,
        "last_context_usage": state.last_context_usage,
        "recovery_status": state.recovery_status,
        "active_auto_reviews": (
            dict(state.active_auto_reviews)
            if state.status not in (StreamStatus.done, StreamStatus.error)
            else {}
        ),
        "model_switches": state.model_switches,
        "sub_agent_tasks": deepcopy(state.sub_agent_tasks),
        "pending_deferred": state.pending_deferred.model_dump(mode="json")
        if state.pending_deferred
        else None,
        "active_queue_item": state.active_queue_item,
        "error": state.error,
        "error_code": state.error_code,
        "prompt_committed": state.prompt_committed,
        "user_message_id": state.user_message_id,
    }


# ---------------------------------------------------------------------------
# Store protocol and implementations
# ---------------------------------------------------------------------------


def _atomic_replace(src: Path, dst: Path, *, attempts: int = 10) -> None:
    """``os.replace`` with retry/backoff for transient Windows lock failures.

    On Windows ``os.replace`` (``MoveFileEx``) raises ``PermissionError``
    (WinError 5) when an antivirus scanner or the Search Indexer momentarily
    holds a handle on the source or destination. These locks clear in a few
    milliseconds, so retry briefly before giving up. On other platforms the
    first attempt effectively always succeeds.
    """
    delay = 0.005
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.2)


@runtime_checkable
class StreamSessionStore(Protocol):
    """Abstract store for in-flight stream session state."""

    async def create(self, state: StreamSessionState) -> None: ...
    async def load(self, chat_id: str) -> StreamSessionState | None: ...
    async def save(self, state: StreamSessionState) -> None: ...
    async def mark_terminal(self, chat_id: str) -> None: ...
    async def cancel(self, chat_id: str) -> None: ...
    async def delete(self, chat_id: str) -> None: ...


class InMemoryStreamSessionStore:
    """In-memory store for local-runtime (single-process).

    Active sessions never expire: a tool approval can legitimately stay open
    for an arbitrary amount of time. Terminal snapshots move into a bounded
    TTL cache so a reconnect can recover the final event without retaining
    every chat for the lifetime of the Runtime process.
    """

    TERMINAL_TTL_SECONDS = 300
    MAX_TERMINAL_SESSIONS = 256

    def __init__(
        self,
        *,
        terminal_ttl_seconds: float = TERMINAL_TTL_SECONDS,
        max_terminal_sessions: int = MAX_TERMINAL_SESSIONS,
        timer: Callable[[], float] = time.monotonic,
    ) -> None:
        if terminal_ttl_seconds <= 0:
            raise ValueError("terminal_ttl_seconds must be greater than zero")
        if max_terminal_sessions <= 0:
            raise ValueError("max_terminal_sessions must be greater than zero")
        self._active_sessions: dict[str, StreamSessionState] = {}
        self._terminal_sessions: TTLCache[str, StreamSessionState] = TTLCache(
            maxsize=max_terminal_sessions,
            ttl=terminal_ttl_seconds,
            timer=timer,
        )

    def _store(self, state: StreamSessionState) -> None:
        chat_id = state.chat_id
        if state.status in (StreamStatus.done, StreamStatus.error):
            self._active_sessions.pop(chat_id, None)
            self._terminal_sessions[chat_id] = state
            return
        self._terminal_sessions.pop(chat_id, None)
        self._active_sessions[chat_id] = state

    async def create(self, state: StreamSessionState) -> None:
        self._store(state)

    async def load(self, chat_id: str) -> StreamSessionState | None:
        active = self._active_sessions.get(chat_id)
        if active is not None:
            return active
        return self._terminal_sessions.get(chat_id)

    async def save(self, state: StreamSessionState) -> None:
        self._store(state)

    async def flush(self, chat_id: str) -> None:
        """Match persistent stores' snapshot barrier; memory is always current."""
        return None

    async def mark_terminal(self, chat_id: str) -> None:
        session = await self.load(chat_id)
        if session and session.status not in (StreamStatus.done, StreamStatus.error):
            session.status = StreamStatus.done
        if session:
            self._store(session)

    async def cancel(self, chat_id: str) -> None:
        session = await self.load(chat_id)
        if session:
            session.status = StreamStatus.error
            session.error = "Cancelled"
            self._store(session)

    async def delete(self, chat_id: str) -> None:
        self._active_sessions.pop(chat_id, None)
        self._terminal_sessions.pop(chat_id, None)


class FileStreamSessionStore:
    """JSON-file store for callers that explicitly need stream restart recovery."""

    INTERRUPTED_ERROR = "Stream interrupted while the runtime was unavailable."

    def __init__(self, root: str | os.PathLike[str]) -> None:
        self._root = Path(root)
        self._root.mkdir(parents=True, exist_ok=True)
        self._started_at = time.time()

    def _path(self, chat_id: str) -> Path:
        digest = hashlib.sha256(chat_id.encode("utf-8")).hexdigest()
        return self._root / f"{digest}.json"

    def _read_state(self, chat_id: str) -> StreamSessionState | None:
        path = self._path(chat_id)
        if not path.exists():
            return None
        raw = path.read_text(encoding="utf-8")
        return StreamSessionState.model_validate_json(raw)

    def _write_state(self, state: StreamSessionState) -> None:
        path = self._path(state.chat_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        tmp_path.write_text(state.model_dump_json(), encoding="utf-8")
        try:
            _atomic_replace(tmp_path, path)
        except OSError:
            tmp_path.unlink(missing_ok=True)
            raise

    def _delete_state(self, chat_id: str) -> None:
        try:
            self._path(chat_id).unlink()
        except FileNotFoundError:
            pass

    async def create(self, state: StreamSessionState) -> None:
        await asyncio.to_thread(self._write_state, state)

    async def load(self, chat_id: str) -> StreamSessionState | None:
        state = await asyncio.to_thread(self._read_state, chat_id)
        if state is None:
            return None
        if (
            state.status not in (StreamStatus.done, StreamStatus.error)
            and state.created_at < self._started_at
        ):
            state.status = StreamStatus.error
            state.error = state.error or self.INTERRUPTED_ERROR
            await asyncio.to_thread(self._write_state, state)
        return state

    async def save(self, state: StreamSessionState) -> None:
        await asyncio.to_thread(self._write_state, state)

    async def flush(self, chat_id: str) -> None:
        return None

    async def mark_terminal(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state and state.status not in (StreamStatus.done, StreamStatus.error):
            state.status = StreamStatus.done
            await self.save(state)

    async def cancel(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state:
            state.status = StreamStatus.error
            state.error = "Cancelled"
            await self.save(state)

    async def delete(self, chat_id: str) -> None:
        await asyncio.to_thread(self._delete_state, chat_id)


class RedisStreamSessionStore:
    """Redis-backed store for the BFF (multi-replica).

    Uses plain Redis key-value (HSET/HGET), NOT pub/sub.
    Writes are debounced to avoid per-token Redis round-trips.
    """

    REDIS_KEY_PREFIX = "cairnly:stream_session:"
    TERMINAL_TTL_SECONDS = 300  # auto-cleanup 5 min after terminal

    def __init__(self, redis_client: Any, debounce_seconds: float = 0.15) -> None:
        self._redis = redis_client
        self._debounce_seconds = debounce_seconds
        self._pending_saves: dict[str, asyncio.Task[None]] = {}
        self._pending_state: dict[str, StreamSessionState] = {}

    def _key(self, chat_id: str) -> str:
        return f"{self.REDIS_KEY_PREFIX}{chat_id}"

    async def create(self, state: StreamSessionState) -> None:
        await self._redis.set(self._key(state.chat_id), state.model_dump_json())

    async def load(self, chat_id: str) -> StreamSessionState | None:
        pending = self._pending_state.get(chat_id)
        if pending is not None:
            return pending
        raw = await self._redis.get(self._key(chat_id))
        if raw is None:
            return None
        return StreamSessionState.model_validate_json(raw)

    async def save(self, state: StreamSessionState) -> None:
        """Debounced save — schedules a write after ``debounce_seconds``.

        If another save arrives before the timer fires, the previous one
        is cancelled and only the latest state is written.
        """
        chat_id = state.chat_id

        existing = self._pending_saves.pop(chat_id, None)
        if existing and not existing.done():
            existing.cancel()

        self._pending_state[chat_id] = state  # track latest for flush()

        async def _do_save() -> None:
            await asyncio.sleep(self._debounce_seconds)
            s = self._pending_state.pop(chat_id, state)
            await self._redis.set(self._key(chat_id), s.model_dump_json())
            self._pending_saves.pop(chat_id, None)

        self._pending_saves[chat_id] = asyncio.create_task(_do_save())

    async def flush(self, chat_id: str) -> None:
        """Cancel debounce timer and write the latest state immediately."""
        existing = self._pending_saves.pop(chat_id, None)
        if existing and not existing.done():
            existing.cancel()
        pending = self._pending_state.pop(chat_id, None)
        if pending:
            await self._redis.set(self._key(chat_id), pending.model_dump_json())

    async def mark_terminal(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state and state.status not in (StreamStatus.done, StreamStatus.error):
            state.status = StreamStatus.done
        if state:
            existing = self._pending_saves.pop(chat_id, None)
            if existing and not existing.done():
                existing.cancel()
            self._pending_state.pop(chat_id, None)
            # Flush immediately on terminal (no debounce).
            await self._redis.set(
                self._key(chat_id),
                state.model_dump_json(),
                ex=self.TERMINAL_TTL_SECONDS,
            )

    async def cancel(self, chat_id: str) -> None:
        state = await self.load(chat_id)
        if state:
            state.status = StreamStatus.error
            state.error = "Cancelled"
            existing = self._pending_saves.pop(chat_id, None)
            if existing and not existing.done():
                existing.cancel()
            self._pending_state.pop(chat_id, None)
            await self._redis.set(
                self._key(chat_id),
                state.model_dump_json(),
                ex=self.TERMINAL_TTL_SECONDS,
            )

    async def delete(self, chat_id: str) -> None:
        # Cancel any pending debounced save.
        existing = self._pending_saves.pop(chat_id, None)
        if existing and not existing.done():
            existing.cancel()
        await self._redis.delete(self._key(chat_id))
