"""Sub-agent activity emitter — fan ``subagent`` tool execution + nested
events out to the socket.

Mirrors the elicitation / approval / plan_saved contextvar emitter pattern.
Sources feed this emitter using the child's ``_current_subagent_task_id``.
The parent binds correlation and the child runner substitutes the canonical
async task handle ID before publishing:

1. ``_RuntimeSubAgent`` (child runner) — lifecycle and request recovery:
   start, completion, error, cancellation, waiting, and partial-text rollback.
   ``SubAgentTracingCapability`` reports a delegation rejected before any
   child ran.
2. ``StreamingOpenAIChatModel.request()`` — sub-agent's LLM
   ``text_delta`` / ``thinking_delta`` chunks.
3. ``SubAgentInternalsCapability`` (sub-agent-side) — every internal
   tool call: ``tool_call_start`` / ``tool_result``.
4. ``SubAgentContextManagerCapability`` — local compaction status. Internal
   summary text is suppressed with a temporary empty task binding.

Asyncio inherits ContextVars across nested awaits and ``create_task``,
so all three legs see the same ``task_id`` for one delegated task.
Parallel sibling sub-agents run in separate tasks, each with its own
context copy — the contextvars are per-context so siblings never
collide.

If no emitter is bound (unit tests, CLI without a socket) every emit
is a graceful no-op.
"""

from __future__ import annotations

import contextvars
from dataclasses import dataclass
from typing import Any

from local_runtime.chat.stream.turn_context import current_turn_stream, publish_turn_event
from cairnly_sdk.client.subagents import _js_length, apply_subagent_event

MAX_ACTIVITY_TEXT_CHARS = 40_000
MAX_ACTIVITY_TOOL_CALLS = 100
MAX_ACTIVITY_TOOL_OUTPUT_CHARS = 4_000

_current_subagent_handle: contextvars.ContextVar[Any | None] = contextvars.ContextVar(
    "_current_subagent_handle", default=None
)

# Correlation contextvars (KEPT) — carry sub-agent call context across the three
# emit sources; inherited across awaits / create_task so one delegated task's
# legs share a task_id, while parallel siblings stay isolated per context copy.
_current_subagent_task_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "_current_subagent_task_id", default=None
)

_current_subagent_description: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "_current_subagent_description", default=None
)

_current_subagent_depth: contextvars.ContextVar[int] = contextvars.ContextVar(
    "_current_subagent_depth", default=0
)

_current_subagent_parent_call_id: contextvars.ContextVar[str | None] = (
    contextvars.ContextVar("_current_subagent_parent_call_id", default=None)
)


@dataclass
class _Delegation:
    launched: bool = False


# One parent ``subagent`` call. Upstream can reject it before any child runs.
_current_delegation: contextvars.ContextVar[_Delegation | None] = contextvars.ContextVar(
    "_current_subagent_delegation", default=None
)


def mark_delegation_launched() -> None:
    delegation = _current_delegation.get()
    if delegation is not None:
        delegation.launched = True


def _keep_activity_tail(record: dict[str, Any], field: str, request_offset: str) -> None:
    """Bound one streamed activity field to its newest text, like ``toolCalls``.

    A long-running child keeps streaming after the cap, so the snapshot must
    follow its latest output. Trimming the head shifts the current request's
    rollback offset by the same number of (JavaScript) characters.
    """
    text = record.get(field)
    if not isinstance(text, str) or len(text) <= MAX_ACTIVITY_TEXT_CHARS:
        return
    kept = text[-MAX_ACTIVITY_TEXT_CHARS:]
    if isinstance(record.get(request_offset), int):
        dropped = _js_length(text) - _js_length(kept)
        record[request_offset] = max(0, record[request_offset] - dropped)
    record[field] = kept


async def emit_for_delegation(
    task_id: str, parent_tool_call_id: str, handle: Any, payload: dict[str, Any]
) -> None:
    """Publish a parent-side event about one child, from outside the child."""
    resets: list[tuple[contextvars.ContextVar[Any], contextvars.Token[Any]]] = [
        (_current_subagent_task_id, _current_subagent_task_id.set(task_id)),
        (_current_subagent_parent_call_id, _current_subagent_parent_call_id.set(parent_tool_call_id)),
        (_current_subagent_depth, _current_subagent_depth.set(_current_subagent_depth.get() + 1)),
        (_current_subagent_handle, _current_subagent_handle.set(handle)),
    ]
    try:
        await emit_subagent(payload)
    finally:
        for var, token in reversed(resets):
            var.reset(token)


async def emit_subagent(payload: dict[str, Any]) -> None:
    """Decorate ``payload`` with the active task_id / depth / parent and publish
    a ``sub_agent_event`` into the per-turn ChatStream.

    Silent no-op when called outside a sub-agent task (no task_id bound) or when
    no turn stream is bound (CLI / tests).
    """
    task_id = _current_subagent_task_id.get()
    if task_id is None:
        return
    decorated = {
        "task_id": task_id,
        "depth": _current_subagent_depth.get(),
        "parent_tool_call_id": _current_subagent_parent_call_id.get(),
        **payload,
    }
    handle = _current_subagent_handle.get()
    if handle is not None:
        activity = getattr(handle, "activity", None)
        if activity is None:
            activity = handle.activity = {}
        apply_subagent_event(activity, decorated)
        # Lets task-state polls detect activity changes without comparing text.
        handle.activity_revision = getattr(handle, "activity_revision", 0) + 1
        record = activity.get(task_id)
        if record is not None:
            for field, request_offset in (
                ("text", "requestTextLength"),
                ("thinking", "requestThinkingLength"),
            ):
                _keep_activity_tail(record, field, request_offset)
            # A final result is written once. Like the registry's result
            # preview, keep its beginning: clients holding the complete
            # streamed result recognise a prefix and keep their full copy.
            for field in ("output", "error"):
                if isinstance(record.get(field), str):
                    record[field] = record[field][:MAX_ACTIVITY_TEXT_CHARS]
            record["toolCalls"] = record["toolCalls"][-MAX_ACTIVITY_TOOL_CALLS:]
            for call in record["toolCalls"]:
                for field in ("args", "result"):
                    if isinstance(call.get(field), str):
                        call[field] = call[field][:MAX_ACTIVITY_TOOL_OUTPUT_CHARS]
        # A monitored child belongs to the chat registry after handoff. Its
        # bounded activity snapshots continue to reach clients independently
        # of the closed parent stream, without reviving the parent turn.
        if getattr(handle, "detached", False):
            return
    stream = current_turn_stream()
    if stream is not None and getattr(stream, "_closed", False):
        return
    await publish_turn_event("sub_agent_event", decorated)
