"""Token usage of a turn and the context size recorded for its chat."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import structlog

from local_runtime.harness.usage import usage_payload_from_obj

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent

logger = structlog.get_logger(__name__)

_EMPTY_USAGE = {
    "input_tokens": 0,
    "output_tokens": 0,
    "total_tokens": 0,
    "cache_read_tokens": 0,
    "cache_write_tokens": 0,
}


class TurnUsage:
    """Accumulates usage across a turn's model requests."""

    def __init__(self, agent: ChatAgent) -> None:
        self._agent = agent
        # The most recent request's usage, and the sum over the turn.
        self.last: dict[str, int] | None = None
        self.turn: dict[str, int] | None = None
        # The whole run's usage as pydantic-ai reports it at the end of a run.
        self.latest_run: dict[str, int] | None = None
        # Whether a per-request usage event arrived in the current run; the
        # run total then must not replace ``last``.
        self.request_usage_seen = False

    @property
    def for_turn(self) -> dict[str, int] | None:
        return self.turn or self.last

    def capture(self, usage: dict[str, Any]) -> dict[str, int]:
        normalized = usage_payload_from_obj(usage) or dict(_EMPTY_USAGE)
        self.last = normalized
        if self.turn is None:
            self.turn = dict(normalized)
        else:
            for key in normalized:
                self.turn[key] = int(self.turn.get(key) or 0) + int(normalized.get(key) or 0)
        return normalized

    def observe_run_usage(self, run_usage: Any) -> None:
        """Record the run total from an ``AgentRunResultEvent``."""
        usage_payload = usage_payload_from_obj(run_usage)
        self.latest_run = usage_payload
        if usage_payload is not None and not self.request_usage_seen:
            self.last = usage_payload

    def near_context_limit(self) -> bool:
        agent = self._agent
        trigger = agent._context_ledger.trigger_tokens(agent._context_window, agent._compact_threshold)
        if trigger is None or not self.last:
            return False
        return int(self.last.get("input_tokens") or 0) >= trigger

    async def record_boundary(self, *, source: str) -> dict[str, Any] | None:
        if not self.last:
            return None
        input_tokens = self.last.get("input_tokens")
        if input_tokens is None:
            return None
        return await self.record_segment_context(input_tokens, source=source)

    async def record_segment_context(
        self,
        tokens: int,
        *,
        source: str,
        context_window: int | None = None,
        failure_message: str = "Failed to update chat segment context",
    ) -> dict[str, Any] | None:
        agent = self._agent
        try:
            return await agent._message_store.update_latest_segment_context(
                chat_id=agent.chat_id,
                tokens=tokens,
                context_window=context_window or agent._context_window,
                llm_id=agent._llm_id,
                harness_mode=agent._harness_mode,
                source=source,
                breakdown=agent._context_snapshot(),
            )
        except Exception:
            logger.warning(
                failure_message,
                chat_id=agent.chat_id,
                source=source,
                exc_info=True,
            )
            return None

    async def record_context_usage(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        """Record a ``context_usage`` event's estimate as the chat's context."""
        agent = self._agent
        value = payload.get("context_tokens_estimate")
        if value is None:
            return None
        try:
            tokens = int(value)
        except (TypeError, ValueError):
            return None
        if tokens == 0:
            existing = await agent._message_store.latest_segment_context_info(
                chat_id=agent.chat_id
            )
            try:
                existing_tokens = int((existing or {}).get("tokens") or 0)
            except (TypeError, ValueError):
                existing_tokens = 0
            if existing_tokens > 0:
                return existing
        return await self.record_segment_context(
            tokens,
            source=str(payload.get("source") or "context_usage"),
            context_window=payload.get("context_window"),
            failure_message="Failed to update chat segment context from live context usage",
        )
