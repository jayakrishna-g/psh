"""Usage as a best-effort (drop-oldest) ChatStream subscriber.

Consumes ``ContextUsage`` events and updates the chat's latest-segment context
metadata, preserving the zero-suppression rule from the legacy
``_emit_context_usage``: a ``context_tokens_estimate == 0`` update is suppressed
when an active segment already has a positive token count (so a spurious zero
does not clobber a real reading).

Best-effort: a failure here never blocks the turn (the subscriber is registered
non-critical with a drop-oldest queue).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

import structlog

from local_runtime.chat.stream.events import ContextUsage, TurnEvent

logger = structlog.get_logger(__name__)

# (tokens) -> existing positive tokens for this chat's active segment, or 0.
ExistingTokensFn = Callable[[], Awaitable[int]]
UpdateFn = Callable[[dict], Awaitable[None]]


def should_suppress_zero(tokens: int | None, existing_tokens: int) -> bool:
    """Suppress a zero-token update when an active segment already has tokens."""
    return tokens == 0 and existing_tokens > 0


def coerce_tokens(payload: dict) -> int | None:
    raw = payload.get("context_tokens_estimate")
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


class UsageSubscriber:
    """Updates segment context from ``ContextUsage`` facts (zero-suppressed)."""

    def __init__(
        self,
        *,
        existing_tokens: ExistingTokensFn,
        update: UpdateFn,
    ) -> None:
        self._existing_tokens = existing_tokens
        self._update = update

    async def __call__(self, event: TurnEvent) -> None:
        if not isinstance(event, ContextUsage):
            return
        tokens = coerce_tokens(event.payload)
        if tokens is None:
            return
        if tokens == 0:
            existing = await self._existing_tokens()
            if should_suppress_zero(tokens, existing):
                logger.debug(
                    "Suppressing zero context_usage over active segment context",
                    existing_tokens=existing,
                    source=event.payload.get("source"),
                )
                return
        await self._update(event.payload)
