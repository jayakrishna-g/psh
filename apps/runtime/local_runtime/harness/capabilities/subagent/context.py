"""Compact a child's context locally when a provider rejects its size."""
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from local_runtime.chat.request_recovery import RerunModelRequestStep
from local_runtime.harness.capabilities.subagent.events import (
    _current_subagent_task_id,
    emit_subagent,
)
from local_runtime.harness.context_capability import RuntimeContextManagerCapability
from local_runtime.llm.context_errors import is_context_overflow_error
from local_runtime.llm.retry_transport import (
    LlmHttpRetryObserverEvent,
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    observe_llm_http_retries,
)
from pydantic_ai import Agent, AgentRunResult
from pydantic_ai.capabilities import WrapRunHandler
from pydantic_ai.capabilities.abstract import WrapModelRequestHandler
from pydantic_ai.messages import ModelMessage, ModelRequest, ModelResponse, UserPromptPart
from pydantic_ai.models import ModelRequestContext
from pydantic_ai.tools import RunContext
from pydantic_ai_summarization import SummarizationProcessor
from pydantic_ai_summarization._cutoff import async_count_tokens
from pydantic_ai_summarization.processor import CompressionPlan, SummarizationResult

if TYPE_CHECKING:
    pass

# Summaries this child run produced: the history each replaced, and the summary.
_run_summaries: ContextVar[list[tuple[list[ModelMessage], ModelMessage]] | None] = ContextVar(
    "_subagent_run_summaries", default=None
)
# Set while a step reruns after an overflow compaction: one retry per rejected
# request, so another overflow then propagates normally.
_rerunning_after_compaction: ContextVar[bool] = ContextVar(
    "_subagent_rerunning_after_compaction", default=False
)


def _comparable(messages: list[ModelMessage]) -> list[ModelMessage]:
    # A retried step re-sends the same request with a new timestamp.
    return [replace(m, timestamp=None) if isinstance(m, ModelRequest) else m for m in messages]


class SubAgentContextManagerCapability(RuntimeContextManagerCapability):
    @property
    def _processor(self) -> SummarizationProcessor:
        processor = self._summarization_processor
        assert processor is not None  # compression runs only with one configured
        return processor

    async def wrap_run(self, ctx: RunContext[Any], *, handler: WrapRunHandler) -> AgentRunResult[Any]:
        # Sibling tasks share this compiled capability; summaries are per run.
        token = _run_summaries.set([])
        try:
            return await handler()
        finally:
            _run_summaries.reset(token)

    async def _summarize(self, plan: CompressionPlan, focus: str | None = None) -> SummarizationResult:
        await emit_subagent(
            {"kind": "task_status", "status": "compacting", "message": "Compacting context…"}
        )
        # Summary requests are nested model calls, not attempts at the child's
        # pending graph step. Their text is internal and must not enter its UI.
        token = _current_subagent_task_id.set(None)

        async def ignore_retry(_event: LlmHttpRetryObserverEvent) -> None:
            pass

        try:
            with (
                bind_llm_attempt_budget(LlmRequestAttemptBudget()),
                observe_llm_http_retries(ignore_retry),
            ):
                return await self._processor.execute_plan(plan, focus)
        finally:
            _current_subagent_task_id.reset(token)
            await emit_subagent({"kind": "task_status", "status": "running"})

    @staticmethod
    def _remember(plan: CompressionPlan, result: SummarizationResult) -> None:
        summaries = _run_summaries.get()
        if summaries is not None:
            summaries.append((deepcopy(plan.messages_to_summarize), result.messages[0]))

    @staticmethod
    def _replay_summaries(messages: list[ModelMessage]) -> list[ModelMessage]:
        # Request recovery restores the history from before a failed step,
        # undoing a compaction made during it. Reapply that summary rather than
        # overflowing and paying for a new one.
        for summarized, summary in reversed(_run_summaries.get() or []):
            count = len(summarized)
            if len(messages) >= count and _comparable(messages[:count]) == _comparable(summarized):
                return [summary, *messages[count:]]
        return messages

    async def _run_compression(self, messages: list[ModelMessage], focus: str | None, *, force: bool) -> list[ModelMessage]:
        # The base driver plans the same way; this one wraps the summary call.
        # Children configure no compression hooks. The trigger is the measured
        # one (instructions and tools included), so the processor's own
        # message-only check must not veto it.
        if not force and not self.compaction_due(await self.message_tokens(messages)):
            return messages
        plan = await self._processor.plan_compression(messages, force=True)
        if plan is None:
            return messages
        result = await self._summarize(plan, focus)
        if not result.summarized:
            return messages
        self._compression_count += 1
        self._remember(plan, result)
        return result.messages

    @staticmethod
    def _retain_task(
        original: list[ModelMessage], compacted: list[ModelMessage]
    ) -> list[ModelMessage]:
        # The task remains user-level input for subsequent command reviews.
        # A summary's system text cannot substitute for that authorization.
        if any(isinstance(p, UserPromptPart) for m in compacted for p in m.parts):
            return compacted
        for message in reversed(original):
            parts = [p for p in message.parts if isinstance(p, UserPromptPart)]
            if parts:
                return [*compacted, ModelRequest(parts=parts)]
        return compacted

    async def before_model_request(
        self, ctx: RunContext[Any], request_context: ModelRequestContext
    ) -> ModelRequestContext:
        original = list(request_context.messages)
        request_context.messages = self._replay_summaries(request_context.messages)
        # Measured first: the trigger in ``_run_compression`` needs this
        # request's instructions and tools, which only the request context has.
        await self.measure_request(request_context)
        measured = request_context.messages
        result = await super().before_model_request(ctx, request_context)
        result.messages = self._retain_task(original, result.messages)
        if result.messages is not measured:
            # Compacted: the provider will count the smaller request.
            await self.measure_request(result)
        return result

    async def wrap_node_run(self, ctx: RunContext[Any], *, node: Any, handler: Any) -> Any:
        if not Agent.is_model_request_node(node):
            return await handler(node)
        history = deepcopy(ctx.messages)
        original = deepcopy(node)
        try:
            return await handler(node)
        except RerunModelRequestStep:
            pass
        # Rerun the step from its starting history; ``before_model_request``
        # replays the summary the rejected request just produced. Outside the
        # ``except``: pydantic-ai 2 reruns in this task, and an error raised
        # inside the handler would carry the rejected request's context-overflow
        # error as its ``__context__``, so request recovery would read a
        # transient connection error as that non-retryable 400.
        ctx.messages[:] = history
        token = _rerunning_after_compaction.set(True)
        try:
            return await handler(replace(original, request=deepcopy(original.request)))
        finally:
            _rerunning_after_compaction.reset(token)

    async def wrap_model_request(
        self,
        ctx: RunContext[Any],
        *,
        request_context: ModelRequestContext,
        handler: WrapModelRequestHandler,
    ) -> ModelResponse:
        try:
            return await handler(request_context)
        except Exception as error:
            if _rerunning_after_compaction.get() or not is_context_overflow_error(
                getattr(error, "body", None),
                status=getattr(error, "status_code", None),
                error=str(error),
            ):
                raise
            processor = self._summarization_processor
            if processor is None:
                raise
            plan = await processor.plan_compression(request_context.messages, force=True)
            if plan is None:
                raise
            result = await self._summarize(plan)
            if not result.summarized:
                raise
            compacted = self._retain_task(request_context.messages, result.messages)
            before = await async_count_tokens(self.token_counter, request_context.messages)
            after = await async_count_tokens(self.token_counter, compacted)
            if after >= before:
                raise
            self._compression_count += 1
            self._remember(plan, result)
            # pydantic-ai runs a request's handler once: ``wrap_node_run`` reruns
            # the step, and the remembered summary compacts it on the way out.
            raise RerunModelRequestStep from error
