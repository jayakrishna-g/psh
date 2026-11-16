"""How big a request really is, for the runtime's context-managing capabilities."""

from __future__ import annotations

from contextvars import ContextVar
from typing import Any

from local_runtime.harness.context_tokens import ContextTokenLedger, measure_request_overhead
from local_runtime.harness.summarizer import RuntimeSummarizationProcessor, processor_like
from pydantic_ai import RunContext
from pydantic_ai.messages import ModelMessage, ModelResponse
from pydantic_ai.models import ModelRequestContext
from pydantic_ai_summarization import ContextManagerCapability
from pydantic_ai_summarization._cutoff import async_count_tokens

# Our estimate of the request in flight, before calibration, for the provider's
# count to correct. Per task: sibling subagent runs share one capability.
_request_estimate: ContextVar[int | None] = ContextVar("_context_request_estimate", default=None)


class RuntimeContextManagerCapability(ContextManagerCapability):
    """ContextManagerCapability that measures what each request really carries.

    A request is its messages plus its instructions and tool definitions,
    corrected by the provider's count for the previous one (``ledger``), and
    compaction starts at a trigger kept above that fixed overhead. Summaries
    cover the whole history (``RuntimeSummarizationProcessor``).
    """

    def __post_init__(self) -> None:
        super().__post_init__()
        # The chat agent swaps in its own, so the measurements outlive rebuilds.
        self.ledger = ContextTokenLedger()
        self._last_request_estimate: int | None = None
        self._use_runtime_processor()

    async def for_run(self, ctx: RunContext[Any]) -> ContextManagerCapability:
        capability = await super().for_run(ctx)
        # Upstream rebuilds its processor when it resolves the model's window.
        self._use_runtime_processor()
        return capability

    def _use_runtime_processor(self) -> None:
        processor = self._summarization_processor
        if processor is not None and not isinstance(processor, RuntimeSummarizationProcessor):
            self._summarization_processor = processor_like(processor)

    async def measure_request(self, request_context: ModelRequestContext) -> int:
        """Record the request about to be sent; returns its messages' tokens.

        ``ledger.total`` of the result is the whole request as the provider
        would count it: the instructions and tools are measured here.
        """
        message_tokens = await self.message_tokens(request_context.messages)
        self.ledger.record_overhead(
            measure_request_overhead(getattr(request_context, "model_request_parameters", None))
        )
        estimate = message_tokens + self.ledger.overhead_tokens
        _request_estimate.set(estimate)
        self._last_request_estimate = estimate
        return message_tokens

    async def message_tokens(self, messages: list[ModelMessage]) -> int:
        """``messages`` alone, before calibration."""
        return int(await async_count_tokens(self.token_counter, messages))

    async def context_tokens(self, messages: list[ModelMessage]) -> int:
        """A request carrying ``messages``, with the last request's overhead."""
        return self.ledger.total(await self.message_tokens(messages))

    def compaction_due(self, message_tokens: int) -> bool:
        return self.ledger.compaction_due(
            message_tokens, self._resolved_max_tokens, self.compress_threshold
        )

    def trigger_tokens(self) -> int:
        """Where compaction starts, kept above what every request carries."""
        trigger = self.ledger.trigger_tokens(self._resolved_max_tokens, self.compress_threshold)
        return trigger if trigger is not None else self._resolved_max_tokens

    def effective_threshold(self) -> float:
        """``trigger_tokens`` as a share of the window, as the UI shows it."""
        window = self._resolved_max_tokens
        return self.trigger_tokens() / window if window > 0 else self.compress_threshold

    async def after_model_request(
        self,
        ctx: RunContext[Any],
        *,
        request_context: ModelRequestContext,
        response: ModelResponse,
    ) -> ModelResponse:
        estimate = _request_estimate.get()
        if estimate is None:
            estimate = self._last_request_estimate
        usage = getattr(response, "usage", None)
        self.ledger.record_usage(
            estimate,
            getattr(usage, "input_tokens", None),
            getattr(usage, "cache_read_tokens", None),
        )
        return response
