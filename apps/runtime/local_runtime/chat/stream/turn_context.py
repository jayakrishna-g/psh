"""The single per-turn ChatStream binding for capability emitters.

One contextvar holds the active turn's :class:`ChatStream`. Capability emit
helpers (``emit_stream_event``, ``emit_plan_saved``, ``emit_subagent``,
``emit_context_usage``, the approval request emit) publish into it via
:func:`publish_turn_event`, so there is exactly one per-turn output path and one
binding mechanism — replacing the five separate emitter contextvars.

The binding is set in ``run_prompt``'s context *before* the adapter creates its
producer task, so the task (which snapshots context at creation) inherits it and
capabilities running inside ``run_turn`` reach the same stream.
"""

from __future__ import annotations

import contextvars
from typing import TYPE_CHECKING, Any

from local_runtime.chat.stream.events import from_wire

if TYPE_CHECKING:
    from local_runtime.chat.stream.stream import ChatStream

_current_turn_stream: contextvars.ContextVar[Any | None] = contextvars.ContextVar(
    "_current_turn_stream", default=None
)


def bind_turn_stream(stream: ChatStream | None) -> contextvars.Token:
    """Bind a stream, or suppress publishing with None; returns a reset token."""
    return _current_turn_stream.set(stream)


def reset_turn_stream(token: contextvars.Token) -> None:
    # ``run_prompt`` binds the stream inside an async generator and resets it in
    # a ``finally`` that straddles the ``yield``. If a consumer abandons that
    # generator mid-turn (client disconnect, downstream error, superseded turn),
    # CPython finalizes it via a GC-scheduled ``aclose()`` task running in a
    # *fresh* context — not the one where ``set()`` ran. ``reset`` then raises
    # ``ValueError: Token was created in a different Context``. The token's
    # context is already gone, so there is nothing to restore: swallow it rather
    # than let the (unawaited) finalizer task surface a noisy traceback and skip
    # the sibling resets in the same ``finally``.
    try:
        _current_turn_stream.reset(token)
    except ValueError:
        pass


def current_turn_stream() -> ChatStream | None:
    return _current_turn_stream.get()


async def publish_turn_event(event_type: str, payload: dict[str, Any]) -> None:
    """Publish a capability event into the active turn stream (no-op if unbound).

    ``event_type`` always wins over any ``type`` key in ``payload``.
    """
    stream = _current_turn_stream.get()
    if stream is None:
        return
    await stream.publish(from_wire({**payload, "type": event_type}))
