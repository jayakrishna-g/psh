"""Core capability emit helpers + the context-compaction handler binding.

``emit_stream_event`` / ``emit_context_usage`` publish into the per-turn
ChatStream (one output path). The context-compaction *handler* is a separate
per-turn callback (not an emitter) and keeps its own contextvar.
"""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Awaitable, Callable
from typing import Any

import structlog
from local_runtime.chat.stream.turn_context import publish_turn_event

logger = structlog.get_logger(__name__)


# ── Context-compaction handler (KEEP — a per-turn callback, not an emitter) ──
# ``handler(capability, messages, tokens_before, reason)`` returns the history
# the request continues with. When nothing was compacted (the compaction failed
# or was skipped) it returns ``messages`` itself, the same list object: any
# other list, even an equal copy, is taken as compacted history and becomes the
# run's history. ``None`` leaves the capability's own summarization to run.
type ContextCompactionHandler = Callable[[Any, list[Any], int, str], Awaitable[list[Any] | None]]

_current_context_compaction_handler: contextvars.ContextVar[
    ContextCompactionHandler | None
] = contextvars.ContextVar("_current_context_compaction_handler", default=None)


def set_current_context_compaction_handler(
    handler: ContextCompactionHandler | None,
) -> contextvars.Token[
    ContextCompactionHandler | None
]:
    return _current_context_compaction_handler.set(handler)


def reset_current_context_compaction_handler(
    token: contextvars.Token[
        ContextCompactionHandler | None
    ],
) -> None:
    _current_context_compaction_handler.reset(token)


def get_current_context_compaction_handler() -> (
    ContextCompactionHandler | None
):
    return _current_context_compaction_handler.get()


# ── Emit helpers (publish into the per-turn ChatStream) ─────────────────────
async def emit_context_usage(payload: dict[str, Any]) -> None:
    await publish_turn_event("context_usage", payload)


async def emit_stream_event(event_type: str, payload: dict[str, Any]) -> None:
    await publish_turn_event(event_type, payload)


def emit_context_usage_nowait(payload: dict[str, Any]) -> None:
    """Schedule a context-usage publish from sync Pydantic callbacks.

    ``create_task`` snapshots the current context, so the turn-stream binding is
    inherited by the scheduled task when called from within the turn.
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        logger.debug("context_usage emit dropped - no running event loop")
        return
    loop.create_task(emit_context_usage(payload))
