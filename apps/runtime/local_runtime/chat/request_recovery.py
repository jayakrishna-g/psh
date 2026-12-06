"""Retry a failed model step without re-executing completed tools."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from copy import deepcopy
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from openai import APIConnectionError
from pydantic_ai import Agent
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import (
    ModelMessage,
    ModelResponse,
    NativeToolCallPart,
    NativeToolReturnPart,
    PartStartEvent,
)
from cairnly_sdk.core.errors import find_exception, primary_leaf

from local_runtime.chat.connection_wait import ModelConnectionWait
from local_runtime.chat.durable_model_request import DurableModelRequest, RecoveryAborted
from local_runtime.chat.rate_limit_wait import ModelRateLimitWait
from local_runtime.chat.stream.turn_context import publish_turn_event
from local_runtime.error_messages import error_body_type
from local_runtime.llm.context_errors import is_context_overflow_error
from local_runtime.llm.profiles import profile_value
from local_runtime.llm.retry_transport import (
    LLM_ERROR_TYPE_HEADER,
    LLM_HTTP_MAX_ATTEMPTS,
    LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
    NON_RETRYABLE_LLM_ERROR_TYPES,
    LlmAttemptBudgetExhausted,
    LlmHttpRetryExhaustedEvent,
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    observe_llm_http_retries,
)
from local_runtime.network import errors as http_errors

if TYPE_CHECKING:
    from pydantic_ai import AgentStreamEvent, ModelRequestContext, RunContext
    from pydantic_ai.capabilities import (
        AgentNode,
        NodeResult,
        WrapModelRequestHandler,
        WrapNodeRunHandler,
    )

    from local_runtime.chat.rate_limit_wait import RateLimitPlan
    from local_runtime.llm.retry_transport import LlmHttpRetryObserverEvent


def _local_recovery_abort(error: Exception) -> RecoveryAborted | None:
    leaf = primary_leaf(error)
    seen: set[int] = set()
    while leaf is not None and id(leaf) not in seen:
        seen.add(id(leaf))
        if isinstance(leaf, RecoveryAborted):
            return leaf
        leaf = leaf.__cause__
    return None


def _drop_interrupted_reply(messages: list[ModelMessage]) -> None:
    """Drop the partial reply pydantic-ai 2 commits when a request's stream
    fails (``state="interrupted"``); 1.x never added it to the run's history.

    In place, not a restore from a copy: turn progress recognises the reply the
    user saw by the identity of the request it answers, and a stopped turn keeps
    that reply from there. A failed request's own output must never be persisted
    or replayed as if the model had said it.
    """
    while (
        messages
        and isinstance(messages[-1], ModelResponse)
        and getattr(messages[-1], "state", None) == "interrupted"
    ):
        messages.pop()


def retryable_request_error(error: Exception) -> bool:
    if _local_recovery_abort(error) is not None:
        return False
    leaf = find_exception(error, ModelHTTPError) or primary_leaf(error)
    if isinstance(leaf, ModelHTTPError):
        return (
            leaf.status_code in {408, 429, 500, 502, 503, 504}
            and error_body_type(leaf.body) not in NON_RETRYABLE_LLM_ERROR_TYPES
        )
    seen = set()
    connection_error = False
    while leaf is not None and id(leaf) not in seen:
        seen.add(id(leaf))
        if isinstance(leaf, http_errors.HTTPStatusError):
            return (
                leaf.response.status_code in {408, 429, 500, 502, 503, 504}
                and leaf.response.headers.get(LLM_ERROR_TYPE_HEADER) not in NON_RETRYABLE_LLM_ERROR_TYPES
            )
        if isinstance(
            leaf,
            (
                *http_errors.TransportError,
                TimeoutError,
                ConnectionError,
                APIConnectionError,
                LlmAttemptBudgetExhausted,
            ),
        ):
            # SDK connection errors need not have an httpx cause, and a raw OS
            # connection error can arrive unwrapped (openai 3 wraps only the
            # httpx2 errors a transport raises). So can our transport's
            # refusal to send past the attempt budget, which only transient
            # failures use up (openai 2 wrapped it as a connection error).
            # Keep scanning: our transport's wrapped HTTP status still takes
            # precedence.
            connection_error = True
        leaf = leaf.__cause__
    return connection_error


def model_fallback_reason(error: Exception) -> str | None:
    """Model incompatibility may permit switching even when replay cannot help."""
    leaf = primary_leaf(error)
    if isinstance(leaf, ModelHTTPError):
        status, body = leaf.status_code, leaf.body
    elif isinstance(leaf, http_errors.HTTPStatusError):
        status = leaf.response.status_code
        try:
            body = leaf.response.json()
        except (ValueError, *http_errors.StreamError):
            # Not JSON, or a streamed body nobody read: openai>=3 hands our
            # transport's status error over unwrapped, its stream unread.
            body = {"error": {"type": leaf.response.headers.get(LLM_ERROR_TYPE_HEADER)}}
    else:
        return None
    kind = error_body_type(body)
    if kind in NON_RETRYABLE_LLM_ERROR_TYPES | {"authentication_error", "permission_error", "content_policy_violation"}:
        return None
    if is_context_overflow_error(body, status=status, error=str(leaf)):
        return None  # Keep reactive compaction responsible for context overflow.
    if status == 429:
        return "rate_limited"
    if status in {400, 404, 422}:
        return "model_rejected"
    return None


MODEL_REQUEST_MAX_ATTEMPTS = LLM_HTTP_MAX_ATTEMPTS


class RerunModelRequestStep(Exception):  # a control signal, not an error
    """Raised from ``wrap_model_request`` by a capability that fixed what made
    the request fail and reruns the whole model-request step itself, from its
    own ``wrap_node_run``. pydantic-ai v2 lets a request call its handler only
    once, so retrying inside ``wrap_model_request`` is no longer possible.
    Recovery code must pass it through untouched: it is not a failure.
    """


class ModelRequestRecovery(AbstractCapability):
    """Each model node gets at most four retries; tool nodes are never replayed.

    A rate limit is waited out instead (``rate_limit_wait``): the same request
    goes again on the same model once the limit lifts, without using a retry.
    Rate limits never switch models.
    """

    def __init__(
        self,
        *,
        enabled: bool = True,
        allow_fallback: bool = True,
        fallback_candidates: Callable[[], Awaitable[list[str]]] | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        journal_factory: Callable[[], DurableModelRequest] | None = None,
        connection_wait: ModelConnectionWait | None = None,
        rate_limit_wait: ModelRateLimitWait | None = None,
        emit: Callable[[str, dict], Awaitable[None]] = publish_turn_event,
    ) -> None:
        self.enabled = enabled
        self.allow_fallback = allow_fallback
        self.fallback_candidates = fallback_candidates
        self.sleep = sleep
        self.journal_factory = journal_factory
        self.connection_wait = connection_wait
        self.rate_limit_wait = rate_limit_wait
        self.emit = emit
        self.journal: DurableModelRequest | None = None
        self.attempt = 0
        self.in_model = False
        self.checkpoint_sent = False
        self.transport_exhausted = False
        self.handled_failure = False
        self.checkpoint_messages: list[ModelMessage] | None = None
        self.native_tool_activity = False
        self.budget = LlmRequestAttemptBudget()
        self.fallback_record = None

    def waits_out(self, error: Exception) -> bool:
        """This failure is a rate limit the request will wait out."""
        return (
            self.enabled
            and self.rate_limit_wait is not None
            and not self.native_tool_activity
            and model_fallback_reason(error) == "rate_limited"
        )

    async def _wait_out_rate_limit(self, error: Exception) -> bool:
        """Wait until the limit lifts; False when this 429 should fail as usual."""
        assert self.rate_limit_wait is not None
        plan = await self.rate_limit_wait.plan(error)
        if plan is None:
            return False
        # The rate-limited send is given back: waits never use up attempts.
        self.budget.attempts = max(0, self.budget.attempts - 1)
        journal = self.journal if self.journal is not None and self.journal.prepared else None

        async def persist(current: RateLimitPlan) -> None:
            # Durable, so a restart keeps waiting rather than sending early.
            if journal is not None:
                await journal.rate_limited(current.resume_at, list(current.limits))

        await self.rate_limit_wait.wait(
            plan,
            emit=self.emit,
            validate=journal.validate_pending if journal is not None else None,
            persist=persist,
            user_message_id=journal.record.user_message_id if journal is not None else None,
        )
        return True

    def can_retry(self, error: Exception) -> bool:
        return (
            self.enabled
            and self.attempt < MODEL_REQUEST_MAX_ATTEMPTS - 1
            and not self.budget.exhausted
            and not self.transport_exhausted
            and not self.native_tool_activity
            and retryable_request_error(error)
        )

    async def wrap_model_request(self, ctx: RunContext[Any], *, request_context: ModelRequestContext, handler: WrapModelRequestHandler) -> ModelResponse:
        if not self.enabled:
            return await handler(request_context)
        # Retain completed responses and tool returns even if retries exhaust
        # before AgentRunResult exists. Never persist a failed partial response.
        # The provider projection merges requests and discards metadata. Replay
        # from the graph history, which retains the exact steering identities.
        self.checkpoint_messages = deepcopy(getattr(ctx, "messages", request_context.messages))
        # Capabilities can offer both a native tool and a local fallback. Only
        # tools supported by this model's effective profile run upstream. An
        # unset value means "all" (pydantic-ai's default).
        native_types = profile_value(
            request_context.model.profile, "supported_native_tools"
        )
        if any(
            native_types is None or type(tool) in native_types
            for tool in request_context.model_request_parameters.native_tools
        ):
            # Provider-side work can execute before the first response byte.
            # No event is not proof that no side effect happened.
            self.native_tool_activity = True
            self.budget.replay_safe = False
        if self.journal is not None:
            await self.journal.prepare(
                self.checkpoint_messages, replay_safe=self.budget.replay_safe,
                model_identity={
                    "provider": request_context.model.system,
                    "model": request_context.model.model_name,
                },
            )
        return await handler(request_context)

    async def wrap_node_run(self, ctx: RunContext[Any], *, node: AgentNode[Any], handler: WrapNodeRunHandler[Any]) -> NodeResult[Any]:
        if not self.enabled or not Agent.is_model_request_node(node):
            return await handler(node)
        self.journal = self.journal_factory() if self.journal_factory else None
        connection = self.journal or self.connection_wait
        self.budget = LlmRequestAttemptBudget(
            attempts=self.journal.record.attempts if self.journal else 0,
            prefer_model_fallback=self.allow_fallback,
            before_send=connection.before_send if connection else None,
            on_failure=connection.transport_failed if connection else None,
        )
        history = deepcopy(ctx.messages)
        original = deepcopy(node)
        self.checkpoint_sent = False
        self.in_model = True
        self.transport_exhausted = False
        self.native_tool_activity = False
        if self.rate_limit_wait is not None:
            self.rate_limit_wait.reset()

        async def observe(event: LlmHttpRetryObserverEvent) -> None:
            if isinstance(event, LlmHttpRetryExhaustedEvent):
                self.transport_exhausted = True

        try:
            attempt = 0
            while attempt < MODEL_REQUEST_MAX_ATTEMPTS:
                self.attempt = attempt
                try:
                    with (
                        bind_llm_attempt_budget(self.budget),
                        observe_llm_http_retries(observe, propagate=True),
                    ):
                        result = await handler(node)
                        if self.journal is not None:
                            await self.journal.model_completed()
                        return result
                except RerunModelRequestStep:
                    raise
                except Exception as error:
                    _drop_interrupted_reply(ctx.messages)
                    abort = _local_recovery_abort(error)
                    if abort is not None:
                        self.handled_failure = True
                        raise abort from None
                    if connection is not None:
                        connection.transport_failed(error)
                    if self.waits_out(error):
                        try:
                            waited = await self._wait_out_rate_limit(error)
                        except RecoveryAborted:
                            self.handled_failure = True
                            raise
                        if waited:
                            ctx.messages[:] = deepcopy(history)
                            node = replace(original, request=deepcopy(original.request))
                            continue
                    reason = model_fallback_reason(error)
                    # A rate limit lifts: it is waited out above, never a reason to switch.
                    switchable = reason != "rate_limited"
                    if reason and switchable and self.allow_fallback and not self.native_tool_activity and self.journal is not None and self.journal.prepared:
                        self.fallback_record = await self.journal.store.begin_fallback(
                            self.journal.record.chat_id, self.journal.record.request_id, self.journal.owner,
                            model_error_reason=reason,
                            eligible_models=(await self.fallback_candidates() if self.fallback_candidates else None),
                        )
                        if self.fallback_record is not None:
                            self.journal.record = self.fallback_record
                            self.handled_failure = True
                            raise
                    if not self.can_retry(error):
                        self.handled_failure = True
                        if self.journal is not None and self.journal.prepared:
                            if switchable and self.allow_fallback and not self.native_tool_activity and retryable_request_error(error):
                                self.fallback_record = await self.journal.store.begin_fallback(
                                    self.journal.record.chat_id, self.journal.record.request_id,
                                    self.journal.owner, observed_transient_failure=True,
                                    eligible_models=(await self.fallback_candidates() if self.fallback_candidates else None),
                                )
                                if self.fallback_record is not None:
                                    self.journal.record = self.fallback_record
                            if self.fallback_record is None:
                                await self.journal.store.update(
                                    self.journal.record.chat_id, self.journal.record.request_id, state="failed",
                                )
                        raise
                    ctx.messages[:] = deepcopy(history)
                    node = replace(original, request=deepcopy(original.request))
                    await self.sleep(min(2 ** (attempt + 1), LLM_HTTP_MAX_RETRY_WAIT_SECONDS))
                    attempt += 1
            # can_retry refuses on the last attempt, which therefore returns or raises.
            raise AssertionError("model request attempts ran out without a result")
        finally:
            self.in_model = False

    async def wrap_run_event_stream(self, ctx: RunContext[Any], *, stream: AsyncIterable[AgentStreamEvent]) -> AsyncIterator[Any]:
        if not self.in_model:
            async for event in stream:
                yield event
            return
        if not self.checkpoint_sent:
            yield {"type": "_model_request_checkpoint"}
            self.checkpoint_sent = True
        try:
            async for event in stream:
                # Provider-side tools execute inside the opaque HTTP request.
                # Unlike local graph tools, they have no replay-safe checkpoint.
                if isinstance(event, PartStartEvent) and isinstance(
                    event.part, NativeToolCallPart | NativeToolReturnPart
                ):
                    self.native_tool_activity = True
                    if self.journal is not None:
                        await self.journal.model_completed()
                yield event
        except Exception as error:
            if self.waits_out(error):
                # wrap_node_run waits out the limit and says so itself.
                yield {"type": "_model_request_rollback"}
            elif self.can_retry(error):
                retry_number = self.budget.attempts or self.attempt + 1
                yield {"type": "_model_request_rollback"}
                yield {
                    "type": "status",
                    "status": "llm_retrying",
                    "message": (
                        f"Model request interrupted. Retrying {retry_number}/"
                        f"{MODEL_REQUEST_MAX_ATTEMPTS - 1}…"
                    ),
                    "retry_attempt": retry_number,
                    "max_retries": MODEL_REQUEST_MAX_ATTEMPTS - 1,
                    "wait_seconds": min(2 ** (self.attempt + 1), LLM_HTTP_MAX_RETRY_WAIT_SECONDS),
                }
            raise
