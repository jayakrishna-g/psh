"""Runs one prompt turn against a chat's built agent."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from dataclasses import replace
from typing import TYPE_CHECKING, Any

import structlog
from pydantic_ai import AgentRunResultEvent, DeferredToolRequests
from pydantic_ai.messages import ModelRequest, UserPromptPart
from pydantic_ai.settings import ModelSettings
from cairnly_sdk.app.middleware import traceparent_from_trace_id
from cairnly_sdk.client.event_translator import StreamEventTranslator
from cairnly_sdk.request_delta import DELTA_CONVERSATION_HEADER

from local_runtime.chat.constants import LONG_RUNNING_USAGE_LIMITS
from local_runtime.chat.durable_model_request import DurableModelRequest, RecoveryAborted
from local_runtime.chat.model_fallback import persist_fallback_selection
from local_runtime.chat.request_recovery import ModelRequestRecovery
from local_runtime.chat.steering import SteeringCapability
from local_runtime.chat.turn.compaction import TurnCompaction
from local_runtime.chat.turn.events import new_compaction_event_id
from local_runtime.chat.turn.persistence import TurnPersistence, strip_run_instructions
from local_runtime.chat.turn.recovery import TurnRecovery
from local_runtime.chat.turn.seed import TurnSeeder
from local_runtime.chat.turn.state import TurnRequest, TurnSeed, TurnState
from local_runtime.chat.turn.steering_delivery import TurnSteering
from local_runtime.chat.turn.stream_errors import (
    ErrorAction,
    classify_stream_error,
    emit_llm_retry_status,
    stopped_done,
    stream_event_prevents_replay,
)
from local_runtime.chat.turn.timing import elapsed_ms as elapsed_ms
from local_runtime.chat.turn.usage import TurnUsage
from local_runtime.chat.turn_progress import TurnProgress
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.customization import load_customization_for_agent
from local_runtime.customization.auto_mode import question_timeout_for
from local_runtime.error_messages import humanize_error
from local_runtime.gateway.request_delta import delta_conversation_id
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.tools.approval import request_approval
from local_runtime.harness.usage import usage_payload_from_obj
from local_runtime.llm.retry_transport import (
    LlmHttpRetryExhaustedEvent,
    LlmHttpRetryObserverEvent,
    observe_llm_http_retries,
)
from local_runtime.manager.context import is_manager_chat_id, observation_only
from local_runtime.persistence.chat.history_codec import normalize_model_history
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint
from local_runtime.schemas.storage import PendingApproval

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent

logger = structlog.get_logger(__name__)

# Turn-level retries of a transient stream error, after the transport's own.
_MAX_STREAM_RETRIES = 1




def with_live_prompt(request: ModelRequest, prompt: Any) -> ModelRequest:
    """``request`` with the turn's live prompt as its last part.

    Who wrote what is kept for auto review: when the request says which of its
    prompts are the user's (``runtime_user_prompts``, e.g. none, for the
    runtime's notes), the live prompt is added to that list.
    """
    metadata = dict(request.metadata or {})
    if "runtime_user_prompts" in metadata:
        text = prompt if isinstance(prompt, str) else " ".join(
            item for item in prompt if isinstance(item, str)
        )
        metadata["runtime_user_prompts"] = [*metadata["runtime_user_prompts"], text]
    return replace(
        request,
        parts=[*request.parts, UserPromptPart(content=prompt)],
        metadata=metadata or None,
    )


class _StopTurn(Exception):
    """The turn has ended: its outcome is saved and its last event yielded.

    Raised by the runner's helpers (never inside the model stream's context),
    and caught by ``TurnRunner.stream``, which then returns.
    """


class TurnRunner:
    """Drives one ``TurnRequest`` from its seed to its saved outcome."""

    def __init__(self, agent: ChatAgent, request: TurnRequest) -> None:
        self._agent = agent
        self._request = request

    async def stream(self) -> AsyncGenerator[dict[str, Any], None]:
        agent = self._agent
        request = self._request
        assert agent.workspace_id is not None
        assert agent._agent is not None
        assert agent._model is not None
        assert agent._user_id is not None
        assert agent._llm_id is not None

        workspace_id = agent.workspace_id
        controller = agent._lifecycle_controller
        if agent._state == ChatLifecycleState.UNBUILT:
            await controller.prepare_requested()
            await controller.prepare_succeeded()
            await controller.turn_started()
        elif agent._state == ChatLifecycleState.IDLE:
            await controller.turn_started()

        seeded: list[TurnSeed] = []
        async with aclosing(self._seed(workspace_id, seeded)) as events:
            async for event in events:
                yield event
        if not seeded:
            return
        seed = seeded[0]

        if request.is_resume:
            user_line = await agent._message_store.read_active_message_line(
                workspace_id=workspace_id, chat_id=agent.chat_id, message_id=seed.user_msg_id,
            )
            seed.runtime_event = ((user_line or {}).get("ui") or {}).get("runtime_event")
        active_scratchpad_scope = await agent._bind_active_scratchpad_scope(workspace_id)
        prompt_shell_session = agent._shell_session()
        # A resumed turn (mode="continue", or a resume of one) goes on from the
        # work it had done: its stream and its saved record start with it, and
        # the time it spent stopped is left out of its work time.
        continued = (
            await agent._turn_persistence.continuation_of(
                workspace_id=workspace_id,
                chat_id=agent.chat_id,
                user_message_id=seed.user_msg_id,
            )
            if seed.mode == "continue" or seed.run_user_message is None
            else None
        )
        paused_ms = (
            continued.paused_ms + elapsed_ms(continued.ended_at, seed.turn_started_at)
            if continued is not None
            else None
        )
        deps = HarnessDeps(
            backend=agent._backend,
            scratchpad=active_scratchpad_scope,
            personalization=load_customization_for_agent(agent._settings.resolved_data_dir),
            user_id=agent._user_id,
            user_email=agent._user_email,
            chat_id=agent.chat_id,
            message_id=seed.user_msg_id,
            task_listener=getattr(agent, "_task_listener", None),
            task_managers=agent.task_managers(),
        )

        yield {
            "type": "status",
            "status": "requesting_completion",
            "message": f"Requesting completion from {self._model_display_name()}.",
            "user_message_id": seed.user_msg_id,
        }

        state = TurnState.from_seed(
            seed,
            workspace_id=workspace_id,
            active_scratchpad_scope=active_scratchpad_scope,
            deps=deps,
            translator=StreamEventTranslator(agent._harness_mode or ""),
            continued=continued,
            paused_ms=paused_ms,
            prompt_shell_session=prompt_shell_session,
            assistant_trace_id=uuid.uuid4().hex,
        )
        self._state = state
        if continued is not None:
            yield await state.translator.restore_completed_messages(continued.messages)
        if request.resume_model_request is not None:
            yield await state.translator.restore_completed_messages(
                state.run_message_history[state.pre_turn_count:]
            )

        self._usage = TurnUsage(agent)
        self._recovery = TurnRecovery(
            agent, state, resume_model_request=request.resume_model_request
        )
        self._steering = TurnSteering(agent, state)
        self._compaction = TurnCompaction(
            agent, state, recovery=self._recovery, usage=self._usage
        )
        self._persistence = TurnPersistence(
            agent, state, usage=self._usage, steering=self._steering
        )
        state.deps.steering = self._steering.apply

        logger.debug(
            "LLM trace id generated for assistant turn",
            chat_id=agent.chat_id,
            user_message_id=state.user_msg_id,
            generated_trace_id=state.assistant_trace_id,
            llm_id=agent._llm_id,
            gateway_url=agent._gateway_url,
            mode=state.mode,
        )

        self._compaction.install_capability_handler()
        agent._share_context_ledger()
        await agent._restore_context_ledger()
        async with aclosing(self._compaction.preflight()) as events:
            async for event in events:
                yield event

        try:
            async with aclosing(self._run_until_complete()) as events:
                async for event in events:
                    yield event
        except _StopTurn:
            return

        persisted_turn = await self._persistence.persist_completed()
        usage_event, history_full = await self._compaction.measure_saved_history()
        # Either measure can call for compaction: the provider's count for
        # this turn's requests (left pending by the run, and cleared by any
        # rotation that made it stale) or the recount of the history the next
        # prompt joins. The recount never cancels the provider's count: it is
        # an estimate of the same thing.
        if history_full:
            state.post_turn_compaction_pending = True

        if persisted_turn.committed_event is not None:
            yield persisted_turn.committed_event
        if usage_event is not None:
            yield usage_event
        if state.post_turn_compaction_pending:
            async with aclosing(self._compaction.post_turn(usage_event)) as events:
                async for event in events:
                    yield event
        yield {"type": "done"}

    # ------------------------------------------------------------------
    # Seed
    # ------------------------------------------------------------------

    async def _seed(
        self, workspace_id: str, seeded: list[TurnSeed]
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Find where the turn starts; leaves ``seeded`` empty to end it."""
        agent = self._agent
        request = self._request
        seeder = TurnSeeder(agent, workspace_id)
        if request.resume_model_request is not None:
            seeded.append(await seeder.from_model_request(request.resume_model_request))
        elif request.resume_response is not None:
            # Resume a turn suspended at approval before a restart: seed the loop
            # from the persisted deferred tail + the client's decisions, skipping
            # prepare_turn (no new user prompt).
            seed = await seeder.from_approval(request.resume_response, mode=request.mode)
            if seed is None:
                logger.info(
                    "No matching pending approval to resume",
                    chat_id=agent.chat_id,
                    request_id=request.resume_response.request_id,
                )
                return
            seeded.append(seed)
        elif request.resume_elicitation is not None:
            elicitation, _response, replay_user_message_id = request.resume_elicitation
            seed = await seeder.from_elicitation(replay_user_message_id, mode=request.mode)
            if seed is None:
                logger.info(
                    "No matching durable user turn for elicitation resume",
                    chat_id=agent.chat_id,
                    elicitation_id=elicitation.elicitation_id,
                    user_message_id=replay_user_message_id,
                )
                return
            seeded.append(seed)
        else:
            async with aclosing(seeder.commit_prompt(request, seeded)) as events:
                async for event in events:
                    yield event

    def _model_display_name(self) -> str:
        agent = self._agent
        name = agent._llm_display_name
        if not isinstance(name, str) or not name.strip():
            name = getattr(agent._model, "model_name", None)
        if not isinstance(name, str) or not name.strip():
            assert agent._llm_id is not None  # built before the turn
            return agent._llm_id
        return name.strip()

    # ------------------------------------------------------------------
    # The model run loop
    # ------------------------------------------------------------------

    async def _run_until_complete(self) -> AsyncGenerator[dict[str, Any], None]:
        """Run the model until it completes, through retries and approvals.

        Raises ``_StopTurn`` after yielding the events of a turn that ended
        without completing (stopped, failed, or handed to a fallback model).
        """
        agent = self._agent
        state = self._state
        usage = self._usage
        state.post_turn_compaction_pending = False
        resume = self._request.resume_model_request
        fallback_countdown_pending = bool(resume and resume.state == "switching_model")
        compaction_attempted = False
        stream_errored = False
        last_finish_reason: str | None = None
        retry_count = 0

        while True:
            state.deferred_requests = None
            state.active_prompt_tagged = False
            state.run_result_messages = None
            state.turn_progress = TurnProgress()
            usage.latest_run = None
            usage.request_usage_seen = False
            state.llm_http_retry_exhausted = False

            state.run_message_history = normalize_model_history(state.run_message_history)
            run_kwargs, run_prompt = self._run_kwargs(retry_count)

            request_recovery = self._recovery.new_request_recovery()
            state.request_recovery = request_recovery
            run_kwargs["capabilities"] = [
                SteeringCapability(),
                request_recovery,
                state.turn_progress,
                *([self._agent._reasoning_capability] if self._agent._reasoning_capability is not None else []),
            ]
            if fallback_countdown_pending:
                assert resume is not None  # the countdown only resumes a request
                async with aclosing(self._fallback_countdown(request_recovery, resume)) as events:
                    async for event in events:
                        yield event
                fallback_countdown_pending = False
            # The context manager closes the event stream deterministically on
            # every exit — required from pydantic-ai v2 (bare iteration is gone).
            pydantic_agent = agent._agent
            assert pydantic_agent is not None  # built before the turn, rebuilt in place
            async with pydantic_agent.run_stream_events(
                run_prompt, **run_kwargs
            ) as agent_stream:
                translated_stream = self._translated_agent_stream(agent_stream)
                error_action: ErrorAction | None = None
                last_error_event: dict[str, Any] | None = None
                wire_event: dict[str, Any]
                usage_emitted_in_run = False
                run_is_non_replayable = False
                stopped = False
                try:
                    async for wire_event in translated_stream:
                        wire_event = agent._enrich_tool_result_with_mcp_app(wire_event)
                        agent._persist_enriched_tool_result_mcp_app(state.translator, wire_event)
                        if stream_event_prevents_replay(wire_event):
                            run_is_non_replayable = True
                        if wire_event.get("type") == "usage":
                            if usage_emitted_in_run and not wire_event.get("_request_usage"):
                                continue
                            if wire_event.get("_request_usage"):
                                usage.request_usage_seen = True
                            finish_reason = wire_event.get("finish_reason")
                            if isinstance(finish_reason, str):
                                last_finish_reason = finish_reason
                            normalized_usage = usage_payload_from_obj(wire_event)
                            if normalized_usage is not None:
                                usage.capture(normalized_usage)
                                await usage.record_boundary(source="usage_boundary")
                                if usage.near_context_limit():
                                    state.post_turn_compaction_pending = True
                                usage_emitted_in_run = True
                                wire_event = dict({"type": "usage"}, **normalized_usage)
                        if wire_event.get("type") == "error":
                            if request_recovery.fallback_record is not None:
                                continue
                            if last_finish_reason and "finish_reason" not in wire_event:
                                wire_event = dict(wire_event, finish_reason=last_finish_reason)
                            action = classify_stream_error(wire_event)
                            logger.error(
                                "Agent stream error",
                                chat_id=agent.chat_id,
                                llm_id=agent._llm_id,
                                gateway_url=agent._gateway_url,
                                error=wire_event.get("error"),
                                action=action.value,
                                status_code=wire_event.get("status_code"),
                            )
                            error_action = action
                            last_error_event = wire_event

                            if action == ErrorAction.COMPACT and not compaction_attempted:
                                continue
                            if (
                                action == ErrorAction.RETRY
                                and retry_count < _MAX_STREAM_RETRIES
                                and not run_is_non_replayable
                                and not state.llm_http_retry_exhausted
                                and not request_recovery.handled_failure
                            ):
                                continue

                            # Terminal (not retried/compacted): replace the raw
                            # gateway/model dump with friendly text for the user.
                            # Both the yielded UI event and the persisted error
                            # (via last_error_event below) get the friendly string.
                            humanized = humanize_error(
                                wire_event.get("error"),
                                status_code=wire_event.get("status_code"),
                                error_body=wire_event.get("error_body"),
                                model_is_user_configured=agent._llm_is_user_configured,
                            )
                            # ``error`` stays English for the CLI/extension and as
                            # the desktop's fallback; ``error_code``/``error_detail``
                            # let the desktop rebuild the sentence in the user's
                            # language (see features/chat/lib/chat-error.ts).
                            wire_event = dict(
                                wire_event,
                                error=humanized.message,
                                error_code=humanized.code,
                                error_detail=humanized.detail,
                            )
                            last_error_event = wire_event
                            stream_errored = True
                        yield wire_event
                except asyncio.CancelledError:
                    if not agent._stop_requested:
                        raise
                    # Saved here, before the stream closes; the turn ends once
                    # the stream's context has exited cleanly.
                    await self._persistence.persist_stop()
                    yield stopped_done(agent._stop_reason)
                    stopped = True
                except GeneratorExit:
                    # Backpressure can stop the outer publisher while this iterator
                    # is suspended at yield. Its owner closes us rather than throwing
                    # cancellation into the model read; preserve the same stop commit.
                    if agent._stop_requested:
                        await self._persistence.persist_stop()
                    raise
                finally:
                    await translated_stream.aclose()
            if stopped:
                raise _StopTurn

            if request_recovery.fallback_record is not None:
                async with aclosing(self._switch_to_fallback(request_recovery.fallback_record)) as events:
                    async for event in events:
                        yield event

            # ── Reactive compaction on context window exceeded ─────────
            if error_action == ErrorAction.COMPACT and not compaction_attempted:
                compaction_attempted = True
                async with aclosing(self._reactive_compaction()) as events:
                    async for event in events:
                        yield event
                state.post_turn_compaction_pending = False
                continue

            # ── Soft retry on transient errors ────────────────────────
            if (
                error_action == ErrorAction.RETRY
                and retry_count < _MAX_STREAM_RETRIES
                and not run_is_non_replayable
                and not state.llm_http_retry_exhausted
                and not request_recovery.handled_failure
            ):
                retry_count += 1
                async with aclosing(self._retry_after_backoff(retry_count, last_error_event)) as events:
                    async for event in events:
                        yield event
                continue

            # ── Terminal / exhausted-retry errors ─────────────────────
            if stream_errored:
                await self._persistence.persist_error_state(
                    error_msg=last_error_event.get("error") if last_error_event else None,
                )
                raise _StopTurn

            if usage.latest_run is not None and not usage_emitted_in_run:
                usage.capture(usage.latest_run)
                await usage.record_boundary(source="usage_boundary")
                if usage.near_context_limit():
                    state.post_turn_compaction_pending = True
                yield {"type": "usage", **usage.last}

            if state.deferred_requests is None:
                return

            async with aclosing(self._wait_for_approval()) as events:
                async for event in events:
                    yield event

    def _run_kwargs(self, retry_count: int) -> tuple[dict[str, Any], Any]:
        """The arguments of one model run, and the prompt it sends."""
        agent = self._agent
        state = self._state
        trace_id = state.assistant_trace_id
        traceparent = traceparent_from_trace_id(trace_id)
        trace_headers = {
            "X-Request-Id": trace_id,
            "X-Cairnly-Request-Id": trace_id,
            **({"traceparent": traceparent} if traceparent else {}),
            # The Cairnly gateway keeps this chat's request bodies as one
            # conversation's delta bases, even beside chats that open alike.
            **(
                {}
                if agent._llm_is_user_configured or (
                    agent._composer_prefs is not None and agent._composer_prefs.incognito
                )
                else {DELTA_CONVERSATION_HEADER: delta_conversation_id(agent.chat_id)}
            ),
        }

        run_history = state.run_message_history
        run_prompt = state.run_user_message
        if run_prompt is not None and run_history and isinstance(run_history[-1], ModelRequest):
            # The history ends with a request: the notes before this prompt,
            # or input that never got a reply. The prompt goes in it. As a
            # request of its own it would merge with it once the run's
            # messages are normalized (an approval resume does), and every
            # position after it, which the turn is sliced by, would shift.
            run_history = [*run_history[:-1], with_live_prompt(run_history[-1], run_prompt)]
            run_prompt = None
            state.pre_turn_count = len(run_history)
        body_metadata = {
            "trace_id": trace_id,
            "app_source": "cairnly-desktop",
        }
        run_kwargs: dict[str, Any] = {
            "message_history": run_history,
            "deps": state.deps,
            "usage_limits": getattr(agent.workspace, "usage_limits", LONG_RUNNING_USAGE_LIMITS),
            "model_settings": ModelSettings(
                extra_headers=trace_headers,
                extra_body={"metadata": dict(body_metadata)},
            ),
        }
        logger.debug(
            "LLM request trace metadata prepared",
            chat_id=agent.chat_id,
            generated_trace_id=trace_id,
            traceparent=traceparent,
            extra_headers=trace_headers,
            extra_body_metadata=body_metadata,
            retry=retry_count,
            llm_id=agent._llm_id,
        )
        if state.deferred_results is not None:
            run_kwargs["deferred_tool_results"] = state.deferred_results
        return run_kwargs, run_prompt

    async def _spy_stream(self, stream: AsyncIterator[Any]) -> AsyncIterator[Any]:
        """Pass the agent's events through, keeping the run's final result."""
        state = self._state
        async for event in stream:
            if isinstance(event, AgentRunResultEvent):
                output = getattr(event.result, "output", None)
                state.deferred_requests = output if isinstance(output, DeferredToolRequests) else None
                try:
                    state.run_result_messages = strip_run_instructions(event.result.all_messages())
                except Exception:  # pragma: no cover — defensive
                    state.run_result_messages = None
                # A property from pydantic-ai 1.10x (calling it is deprecated, gone in v2).
                run_usage = getattr(event.result, "usage", None)
                if run_usage:
                    self._usage.observe_run_usage(run_usage)
            yield event

    async def _translated_agent_stream(self, stream: Any) -> AsyncGenerator[dict[str, Any], None]:
        state = self._state

        # The transport is shared across chats, so bind the observer with a
        # contextvar for only this model stream. Publishing through the
        # active ChatStream makes the status visible during the backoff,
        # while the model iterator itself is waiting for its next attempt.
        async def observe_retry(event: LlmHttpRetryObserverEvent) -> None:
            if isinstance(event, LlmHttpRetryExhaustedEvent):
                state.llm_http_retry_exhausted = True
            await emit_llm_retry_status(event)

        with observe_llm_http_retries(observe_retry):
            try:
                async for event in state.translator.stream(self._spy_stream(stream)):
                    yield event
            finally:
                # The SDK's event producer owns the HTTP response. Close it
                # in this task, including when delivery stops at a yield.
                await stream.aclose()

    async def _restart_translator(self) -> AsyncGenerator[dict[str, Any], None]:
        """Start a fresh translator for a rerun of the model.

        A continued turn's stream starts again with the work it continues.
        """
        state = self._state
        state.translator = StreamEventTranslator(self._agent._harness_mode or "")
        if state.continued is not None:
            yield await state.translator.restore_completed_messages(state.continued.messages)

    async def _stop(self) -> AsyncGenerator[dict[str, Any], None]:
        """Save the turn the user (or app) stopped; the caller then ends it."""
        await self._persistence.persist_stop()
        yield stopped_done(self._agent._stop_reason)

    async def _fail(
        self, message: str, **fields: Any
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Save the turn as failed with ``message``; the caller then ends it."""
        await self._persistence.persist_error_state(error_msg=message)
        yield {"type": "error", "error": message, **fields}

    # ------------------------------------------------------------------
    # Recovery: model fallback
    # ------------------------------------------------------------------

    async def _fallback_countdown(
        self, request_recovery: ModelRequestRecovery, record: RecoveryCheckpoint
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Count down to the fallback model a resumed request switches to."""
        agent = self._agent
        state = self._state
        store = agent._recovery_store
        assert store is not None  # a resumed request was checkpointed in it
        fallback_origin = self._recovery.fallback_origin
        # The switch to switching_model records the model it falls back from.
        assert fallback_origin is not None
        request_recovery.checkpoint_messages = list(state.run_message_history)
        request_recovery.journal = DurableModelRequest(
            store, record, owner=agent._recovery_owner, resumed=True,
        )
        try:
            for seconds in range(5, 0, -1):
                current = await store.get(agent.chat_id)
                if (agent._invalidated or current is None or not current.recoverable
                        or current.request_id != record.request_id):
                    raise RecoveryAborted("Model switch was cancelled or superseded")
                yield {
                    "type": "status", "status": "switching_model",
                    "message": (f"{fallback_origin} is rate limited. Switching to {record.llm_id}"
                                if record.payload.get("fallback_reason") == "rate_limited" else
                                f"{fallback_origin} rejected this request. Switching to {record.llm_id}"
                                if record.payload.get("fallback_reason") == "model_rejected" else
                                f"Switching to {record.llm_id} as {fallback_origin} is not reachable"),
                    "from_model": fallback_origin, "to_model": record.llm_id,
                    "wait_seconds": seconds,
                }
                await asyncio.sleep(1)
        except asyncio.CancelledError:
            if not agent._stop_requested:
                raise
            async with aclosing(self._stop()) as events:
                async for event in events:
                    yield event
            raise _StopTurn from None
        current = await store.get(agent.chat_id)
        if (agent._stop_requested or agent._invalidated or current is None or not current.recoverable
                or current.request_id != record.request_id):
            raise RecoveryAborted("Model switch was cancelled or superseded")
        switch_id = await agent._message_store.append_model_switch(
            workspace_id=state.workspace_id, chat_id=agent.chat_id,
            request_id=record.request_id, from_model=fallback_origin, to_model=record.llm_id,
        )
        yield {"type": "status", "status": "model_switched", "switch_id": switch_id,
               "from_model": fallback_origin, "to_model": record.llm_id,
               "message": f"Switched model to {record.llm_id}"}

    async def _switch_to_fallback(
        self, record: RecoveryCheckpoint
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Hand the failed request to the fallback model the recovery chose."""
        agent = self._agent
        state = self._state
        store = agent._recovery_store
        workspace = agent.workspace
        assert store is not None and workspace is not None  # recovery chose this record
        async with aclosing(self._restart_translator()) as events:
            async for event in events:
                yield event
        yield await state.translator.restore_completed_messages(
            agent._message_store.load_messages(record.payload['messages'])[state.pre_turn_count:]
        )
        if (agent._invalidated or record.history_revision != await self._recovery.revision(record.history_revision)
                or not await persist_fallback_selection(agent._chat_service, record, registry=workspace.llm_registry, store=store)):
            await store.update(agent.chat_id, record.request_id, state="superseded")
            raise RecoveryAborted("Conversation changed before model fallback")
        try:
            await agent._build()
        except Exception:
            failure = self._fail(
                "Could not start the fallback model. Please choose a model and retry.",
                error_code="model_fallback_failed",
            )
            async with aclosing(failure) as events:
                async for event in events:
                    yield event
            raise _StopTurn from None
        async with aclosing(agent._stream_turn(prompt=None, resume_model_request=record)) as events:
            async for event in events:
                yield event
        raise _StopTurn

    # ------------------------------------------------------------------
    # Error handling
    # ------------------------------------------------------------------

    async def _reactive_compaction(self) -> AsyncGenerator[dict[str, Any], None]:
        """Compact after the provider rejected the context as too long."""
        agent = self._agent
        compaction = self._compaction
        cap = compaction.capability()
        if cap is None:
            logger.error("Context window exceeded but no ContextManagerCapability found")
            async with aclosing(self._fail("Context window exceeded and compaction is unavailable.")) as events:
                async for event in events:
                    yield event
            raise _StopTurn

        reason = "reactive_compaction"
        compaction_id = new_compaction_event_id(reason)
        yield compaction.started_event(
            compaction_id=compaction_id,
            reason=reason,
            message="Context limit reached. Compacting conversation history before retrying...",
            context_tokens_estimate=(self._usage.last or {}).get("input_tokens"),
        )
        yield {
            "type": "status",
            "status": "compacting_conversation",
            "message": "Context limit reached. Compacting conversation history...",
        }

        failed = False
        try:
            rotation = await compaction.rotate(reason=reason, cap=cap)
            if not rotation.rotated:
                yield compaction.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="failed",
                    message="Context compaction failed because no summary was produced.",
                )
                await self._persistence.persist_error_state(
                    error_msg="Context window exceeded and compaction produced no summary."
                )
                yield {
                    "type": "error",
                    "error": "Context window exceeded and compaction produced no summary.",
                }
                failed = True
            else:
                yield compaction.rotated_event(rotation)
                yield compaction.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="completed",
                    rotation=rotation,
                    message="Context compaction complete. Retrying with the compacted context.",
                )
                async with aclosing(self._restart_translator()) as events:
                    async for event in events:
                        yield event
                logger.info(
                    "Compaction complete, retrying",
                    chat_id=agent.chat_id,
                    new_segment=rotation.new_seq,
                )
        except Exception:
            logger.exception("Compaction failed", chat_id=agent.chat_id)
            yield compaction.finished_event(
                compaction_id=compaction_id,
                reason=reason,
                status="failed",
                message="Context compaction failed.",
            )
            await self._persistence.persist_error_state(
                error_msg="Context window exceeded and compaction failed."
            )
            yield {
                "type": "error",
                "error": "Context window exceeded and compaction failed.",
            }
            failed = True
        if failed:
            raise _StopTurn

    async def _retry_after_backoff(
        self, retry_count: int, last_error_event: dict[str, Any] | None
    ) -> AsyncGenerator[dict[str, Any], None]:
        agent = self._agent
        delay = min(2**retry_count, 8)
        logger.info(
            "Transient error, retrying",
            chat_id=agent.chat_id,
            retry=retry_count,
            delay=delay,
            error=last_error_event.get("error") if last_error_event else None,
        )
        yield {
            "type": "status",
            "status": "retrying",
            "message": f"Transient error — retrying in {delay}s…",
        }
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            if not agent._stop_requested:
                raise
            async with aclosing(self._stop()) as events:
                async for event in events:
                    yield event
            raise _StopTurn from None
        async with aclosing(self._restart_translator()) as events:
            async for event in events:
                yield event

    # ------------------------------------------------------------------
    # Approval
    # ------------------------------------------------------------------

    async def _wait_for_approval(self) -> AsyncGenerator[dict[str, Any], None]:
        """Ask the user about the run's deferred tool calls, then resume."""
        agent = self._agent
        state = self._state
        store = agent._message_store
        await agent._lifecycle_controller.approval_requested()
        checkpoint_messages = tuple(self._steering.model_history_tail(state.run_result_messages))

        async def checkpoint_pending(
            request_id: str,
            wire_calls: list[dict[str, Any]],
            messages: tuple[Any, ...] = checkpoint_messages,
        ) -> None:
            """Durably record the suspended approval so the turn can resume
            after a restart (the in-memory future does not survive one)."""
            await store.write_pending_approval(
                workspace_id=state.workspace_id,
                chat_id=agent.chat_id,
                pending=PendingApproval(
                    request_id=request_id,
                    wire_tool_calls=wire_calls,
                    deferred_messages=store.dump_messages(list(messages)),
                    user_message_id=state.user_msg_id,
                    created_at=state.turn_started_at,
                    user_content_parts=state.user_content_parts,
                    manager_observation_only=(
                        observation_only.get() if is_manager_chat_id(agent.chat_id) else None
                    ),
                ),
            )

        try:
            if agent._non_interactive:
                raise RuntimeError(
                    "Cairnly SDK sessions are non-interactive; approval requests are not supported."
                )
            auto_mode = bool(agent._composer_prefs and agent._composer_prefs.auto_mode)
            deferred_requests = state.deferred_requests
            assert deferred_requests is not None  # the run stopped for these
            try:
                state.deferred_results = await request_approval(
                    deferred_requests,
                    permissions=agent._permissions,
                    on_published=checkpoint_pending,
                    question_timeout=question_timeout_for(
                        agent._settings.resolved_data_dir,
                        auto_mode=auto_mode,
                        goal_running=bool(agent._goal_running and agent._goal_running()),
                    ),
                    # Permissions only: a goal run gets the question
                    # timeout above, never Auto mode's countermands.
                    auto_mode=bool(
                        agent._composer_prefs is not None
                        and agent._composer_prefs.auto_mode
                    ),
                )
            except asyncio.CancelledError:
                if not agent._stop_requested:
                    # Shutdown (not a user stop): keep the checkpoint so the
                    # turn is re-surfaced and resumed on restart.
                    raise
                # User stop: the turn is over — the checkpoint is moot.
                await store.clear_pending_approval(
                    workspace_id=state.workspace_id, chat_id=agent.chat_id
                )
                async with aclosing(self._stop()) as events:
                    async for event in events:
                        yield event
                raise _StopTurn from None
            else:
                # Resolved live: consume the checkpoint before resuming.
                await store.clear_pending_approval(
                    workspace_id=state.workspace_id, chat_id=agent.chat_id
                )
        finally:
            if agent._state == ChatLifecycleState.AWAITING_APPROVAL:
                await agent._lifecycle_controller.approval_resolved()
        if state.run_result_messages is not None:
            state.run_message_history = state.run_result_messages
        # The run's own messages hold the prompt's request: nothing is left
        # to send with a prompt.
        state.run_user_message = None

        # Heal the MCP pool before resuming: sessions routinely die during
        # long approval waits (SSE idle timeouts, stdio child exits, laptop
        # sleep) WITHOUT anything invalidating the agent — ping and
        # reconnect so the continued run doesn't trip over a dead transport
        # as an opaque anyio TaskGroup error. Must run BEFORE the rebuild
        # below: a rebuild sees only currently-connected servers, so
        # healing after it would leave a fresh toolset permanently missing
        # the revived server. Best-effort; the resumed run's own error
        # handling (leaf unwrap + retry classification) remains the
        # backstop.
        await agent._heal_workspace_pool()
        await self._rebuild_if_invalidated()

    async def _rebuild_if_invalidated(self) -> None:
        """Rebuild an agent invalidated while the turn waited for approval.

        A workspace refresh (mcp.json/skills/permissions watch) or eviction
        during the approval wait invalidates this agent while the parked
        coroutine still holds the OLD pydantic-ai Agent — whose MCP toolsets
        are bound to torn-down sessions. Resuming with it dies on first
        contact as an opaque anyio "unhandled errors in a TaskGroup". Rebuild
        before continuing: the fresh agent reuses the same message history +
        deferred results, so the resume is otherwise identical. Best-effort —
        on rebuild failure, continue with the stale agent and let the (now
        leaf-unwrapped) stream error path report the real cause.
        """
        agent = self._agent
        state = self._state
        if agent._rebuild_pending:
            # `invalidate()` defers to the end of the turn whenever the turn
            # lock is held — which it is for the whole approval wait, so a
            # refresh during the wait could only ever set this flag, never
            # `_invalidated`. The guard below therefore never fired on the
            # one path that needs it, and the resume went ahead on toolsets
            # bound to sessions torn down during the wait. Deferring is
            # right for a *streaming* turn (don't swap the agent mid-stream)
            # and wrong here: this point is between the parked stream and
            # its continuation, which is exactly where the rebuild is safe
            # and where the code below already means to do it.
            agent._invalidated = True
            agent._rebuild_pending = False
        # The same turn-start check: the heal above re-enters the same
        # server objects the agent holds, so "a server dropped while the
        # user was away" resumes on the warm agent, while a reconfigured
        # server, a new sign-in or changed preferences rebuild.
        await agent._check_inputs()

        if not agent._invalidated:
            return
        logger.info(
            "Rebuilding invalidated agent before approval resume",
            chat_id=agent.chat_id,
        )
        try:
            async with agent._build_lock:
                if agent._invalidated:
                    await agent._build()
                    agent._invalidated = False
            state.deps = HarnessDeps(
                backend=agent._backend,
                scratchpad=state.active_scratchpad_scope,
                personalization=load_customization_for_agent(
                    agent._settings.resolved_data_dir
                ),
                chat_id=agent.chat_id,
                message_id=state.user_msg_id,
                task_listener=getattr(agent, "_task_listener", None),
                task_managers=agent.task_managers(),
                steering=self._steering.apply,
            )
        except Exception:
            logger.warning(
                "Pre-resume rebuild failed; resuming with stale agent",
                chat_id=agent.chat_id,
                exc_info=True,
            )
