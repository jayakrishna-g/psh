"""Durable context management capability for chat segments."""

from __future__ import annotations

from typing import Any

from local_runtime.harness.capabilities.core.events import (
    ContextCompactionHandler,
    get_current_context_compaction_handler,
)
from local_runtime.harness.capabilities.scratchpad.capability import (
    refresh_scratchpad_request_context,
)
from local_runtime.harness.context_capability import RuntimeContextManagerCapability
from pydantic_ai import RunContext
from pydantic_ai.messages import ModelMessage, ModelRequest, SystemPromptPart


class DurableContextManagerCapability(RuntimeContextManagerCapability):
    """ContextManagerCapability wired into durable chat segment compaction.

    The base measures each request and decides when to compact; manual
    compaction requests and tool-output truncation are upstream's. When it
    decides to compact a parent chat run, this subclass delegates the actual
    compression to the active ChatAgent so the segment store and live UI are
    updated together.
    """

    #: Set by the chat's turn; otherwise the handler bound for the current run.
    compaction_handler: ContextCompactionHandler | None = None

    async def before_model_request(
        self,
        ctx: RunContext[Any],
        request_context: Any,
    ) -> Any:
        messages: list[ModelMessage] = request_context.messages
        message_tokens = await self.measure_request(request_context)
        total = self.ledger.total(message_tokens)
        self._report_usage(total)

        manual_compact = self._compact_requested
        focus = self._compact_focus
        should_compress = self.compaction_due(message_tokens) or manual_compact
        if not should_compress:
            return request_context

        self._compact_requested = False
        reason = "manual_compaction" if manual_compact else "capability_pre_request"

        handler = self.compaction_handler
        if handler is None:
            handler = get_current_context_compaction_handler()
        if handler is not None:
            # Keep `_compact_focus` set across the handler call so the durable
            # handler can honor a manual `compact_conversation(focus=...)`; clear
            # it once consumed (the fallback path below uses the `focus` local).
            try:
                compacted = await handler(self, messages, total, reason)
            finally:
                self._compact_focus = None
            if compacted is not None:
                # A failed or skipped compaction returns the list it was given,
                # which may hold this request's additions only (the handler
                # contract in harness/capabilities/core/events.py).
                rotated = compacted is not messages
                if rotated:
                    self._compression_count += 1
                request_context.messages = compacted
                if ctx is not None and hasattr(ctx.deps, "scratchpad"):
                    request_context = refresh_scratchpad_request_context(
                        request_context,
                        ctx.deps.scratchpad,
                    )
                if rotated:
                    _keep_in_run_history(ctx, request_context.messages)
                self._report_usage(self.ledger.total(await self.measure_request(request_context)))
                return request_context

        self._compact_focus = None
        assert self._summarization_processor is not None
        # The decision is made above; the processor's own trigger counts only
        # the messages and would veto a compaction the overhead calls for.
        plan = await self._summarization_processor.plan_compression(messages, force=True)
        if plan is None:
            return request_context

        if self.on_before_compress is not None:
            self.on_before_compress(messages, plan.cutoff_index)

        result = await self._summarization_processor.execute_plan(plan, focus)
        if result.summarized:
            messages = result.messages
            self._compression_count += 1

        if self.on_after_compress is not None:
            reinject = self.on_after_compress(messages, result.summarized, result.summary)
            if result.summarized and isinstance(reinject, str) and messages:
                first = messages[0]
                if isinstance(first, ModelRequest):
                    messages[0] = ModelRequest(
                        parts=[*first.parts, SystemPromptPart(content=reinject)],
                        instructions=first.instructions,
                    )

        if not result.summarized:
            return request_context

        request_context.messages = messages
        _keep_in_run_history(ctx, messages)
        self._report_usage(self.ledger.total(await self.measure_request(request_context)))
        return request_context

    def _report_usage(self, total: int) -> None:
        if self.on_usage_update is None:
            return
        max_tok = self._resolved_max_tokens
        pct = total / max_tok if max_tok > 0 else 0.0
        # The builder's callback takes the effective threshold as a fourth
        # argument; upstream's three-argument callbacks are not used here.
        self.on_usage_update(pct, total, max_tok, self.effective_threshold())


def _keep_in_run_history(ctx: RunContext[Any] | None, messages: list[ModelMessage]) -> None:
    """Make the compacted messages the run's history, not just this request's.

    Pydantic AI 2 sends a list a ``before_model_request`` hook assigns only to
    that one request. Without this, the next request of the turn compacts the
    full history again, and the turn is persisted from the uncompacted one.
    """
    if ctx is not None:
        ctx.messages[:] = list(messages)
