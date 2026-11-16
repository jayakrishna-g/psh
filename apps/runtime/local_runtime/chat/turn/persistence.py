"""Saving a turn when it completes, stops or fails."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any

import structlog
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart

from local_runtime.chat.turn.state import TurnState
from local_runtime.chat.turn.steering_delivery import TurnSteering
from local_runtime.chat.turn.usage import TurnUsage
from local_runtime.chat.turn_progress import furthest_history
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.harness.capabilities.memory.capability import (
    strip_memory_instructions,
)
from local_runtime.harness.capabilities.personalization import (
    strip_personalization_instructions,
)
from local_runtime.harness.capabilities.scratchpad import (
    strip_scratchpad_instructions,
)
from local_runtime.persistence.chat.turn_notes import (
    STOPPED_FINISH_REASONS,
    UnfinishedCall,
    unfinished_call,
)
from local_runtime.schemas.storage import TurnPersistenceInput

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent

logger = structlog.get_logger(__name__)


def strip_run_instructions(messages: list[Any]) -> list[Any]:
    """Drop the per-run instruction blocks that are never persisted."""
    return strip_personalization_instructions(
        strip_memory_instructions(strip_scratchpad_instructions(messages))
    )


class TurnPersistence:
    """Writes the turn's outcome through ``ChatTurnPersistenceService``."""

    def __init__(
        self,
        agent: ChatAgent,
        state: TurnState,
        *,
        usage: TurnUsage,
        steering: TurnSteering,
    ) -> None:
        self._agent = agent
        self._state = state
        self._usage = usage
        self._steering = steering

    def _with_trace_defaults(self, metadata: dict[str, Any] | None) -> dict[str, Any]:
        trace_id = self._state.assistant_trace_id
        message_metadata = dict(metadata or {})
        message_metadata.setdefault("request_id", trace_id)
        return message_metadata

    # ------------------------------------------------------------------
    # A stopped or failed turn
    # ------------------------------------------------------------------

    def _interrupted_input(
        self,
        *,
        finish_reason: str = "error",
        error_msg: str | None = None,
    ) -> TurnPersistenceInput:
        agent = self._agent
        llm_id, user_id = agent._llm_id, agent._user_id
        assert llm_id is not None and user_id is not None  # built before the turn
        state = self._state
        translator = state.translator
        turn_progress = state.turn_progress
        request_recovery = state.request_recovery
        persisted = translator.persisted
        final_content, content_parts = translator.build_committed_parts()
        model_messages: list[Any] = []
        completed_messages = state.run_result_messages
        if completed_messages is None:
            # A stop or failure ends the run before AgentRunResult. Keep the
            # completed work: the live history holds a reply whose tools were
            # running and any steering applied (the checkpoint may hold more
            # after a retry rolled the live list back).
            completed_messages = furthest_history(
                turn_progress.messages() if turn_progress is not None else state.deps.steering_history,
                request_recovery.checkpoint_messages if request_recovery is not None else None,
            )
        if completed_messages:
            completed_messages = strip_run_instructions(completed_messages)
            model_messages = self._steering.model_history_tail(completed_messages)
        if state.run_result_messages is None:
            if turn_progress is not None:
                # Calls that finished while another of the reply's calls was
                # still running keep their results.
                model_messages = turn_progress.with_finished_results(model_messages)
            # The reply the user saw: what had streamed when they stopped it.
            # A failed request's partial output is never kept, unless it is
            # all the turn produced.
            reply = (
                turn_progress.unsaved_reply()
                if turn_progress is not None and finish_reason in STOPPED_FINISH_REASONS
                else None
            )
            # A resumed turn's content starts with the work it continues,
            # which its history already holds.
            if reply is None and final_content and state.continued is None and not any(
                isinstance(message, ModelResponse) for message in model_messages
            ):
                reply = ModelResponse(parts=[TextPart(content=final_content)])
            if reply is not None:
                model_messages.append(reply)
        return TurnPersistenceInput(
            workspace_id=state.workspace_id,
            chat_id=agent.chat_id,
            mode=state.mode,
            llm_id=llm_id,
            harness_mode=agent._harness_mode,
            user_id=user_id,
            user_message_id=state.user_msg_id,
            started_at=state.turn_started_at,
            effective_prompt=state.effective_prompt,
            user_content_parts=state.user_content_parts,
            runtime_event=state.runtime_event,
            model_messages=model_messages,
            final_content=final_content,
            content_parts=content_parts,
            usage=self._usage.for_turn,
            persisted_usage=persisted.usage,
            service_name=persisted.service_name,
            model_name=persisted.model_name,
            finish_reason=finish_reason,
            message_metadata=self._with_trace_defaults(persisted.message_metadata),
            error_msg=error_msg,
            shell_session=agent._shell_session(),
            shell_session_started=state.prompt_shell_session,
            unfinished_tool_calls=self._unfinished_tool_calls(
                model_messages, finish_reason=finish_reason
            ),
            continues=state.continued.message_id if state.continued is not None else None,
            paused_ms=state.paused_ms,
        )

    def _unfinished_tool_calls(
        self, messages: list[Any], *, finish_reason: str
    ) -> dict[str, UnfinishedCall]:
        """How each tool call of a stopped or failed turn ended, by id.

        Only calls without a result use this (``seal_dangling_tool_calls``).
        """
        deferred_requests = self._state.deferred_requests
        turn_progress = self._state.turn_progress
        awaiting = (
            {call.tool_call_id for call in [*deferred_requests.approvals, *deferred_requests.calls]}
            if deferred_requests is not None
            else set()
        )
        now = time.monotonic()
        endings: dict[str, UnfinishedCall] = {}
        for message in messages:
            if not isinstance(message, ModelResponse):
                continue
            for call in message.parts:
                if not isinstance(call, ToolCallPart):
                    continue
                elapsed = (
                    turn_progress.running_for(call.tool_call_id, now)
                    if turn_progress is not None
                    else None
                )
                endings[call.tool_call_id] = unfinished_call(
                    finish_reason=finish_reason,
                    state=(
                        "awaiting_approval"
                        if call.tool_call_id in awaiting
                        else "running"
                        if elapsed is not None
                        else "not_started"
                    ),
                    tool_name=call.tool_name,
                    elapsed=elapsed,
                )
        return endings

    async def persist_error_state(
        self,
        finish_reason: str = "error",
        error_msg: str | None = None,
    ) -> None:
        """Persist partial state so the user's work survives a refresh."""
        agent = self._agent
        state = self._state
        if agent._state == ChatLifecycleState.STOPPED:
            # The turn was stopped while it was failing: it ended because
            # it was stopped, so it is saved as stopped throughout, with the
            # reply the user saw and stop wording for its calls.
            finish_reason, error_msg = agent._stop_reason, None
        request_recovery = state.request_recovery
        if request_recovery is not None and request_recovery.journal is not None:
            journal = request_recovery.journal
            await journal.store.update(
                agent.chat_id, journal.record.request_id,
                state='cancelled' if finish_reason in STOPPED_FINISH_REASONS else 'failed',
            )
        # A terminal error/stop ends the turn — any suspended-approval
        # checkpoint is moot and must not be resumed later.
        await agent._message_store.clear_pending_approval(
            workspace_id=state.workspace_id, chat_id=agent.chat_id
        )
        turn = self._interrupted_input(
            finish_reason=finish_reason,
            error_msg=error_msg,
        )
        if finish_reason in STOPPED_FINISH_REASONS:
            await agent._turn_persistence.persist_stopped_turn(turn)
        else:
            await agent._turn_persistence.persist_failed_turn(turn)
        await self._steering.acknowledge()

    async def persist_stop(self) -> None:
        self._agent._stop_requested = False
        await self.persist_error_state(finish_reason=self._agent._stop_reason)

    # ------------------------------------------------------------------
    # A completed turn
    # ------------------------------------------------------------------

    async def persist_completed(self) -> Any:
        """Save the completed turn; returns the persistence service's result."""
        agent = self._agent
        llm_id, user_id = agent._llm_id, agent._user_id
        assert llm_id is not None and user_id is not None  # built before the turn
        state = self._state
        trace_id = state.assistant_trace_id
        # The turn ran to completion — a resume consumed its checkpoint, so drop
        # any lingering suspended-approval sidecar (idempotent for normal turns).
        await agent._message_store.clear_pending_approval(
            workspace_id=state.workspace_id, chat_id=agent.chat_id
        )
        persisted = state.translator.persisted
        final_content, content_parts = state.translator.build_committed_parts()
        model_messages: list[Any] = []
        if state.run_result_messages:
            model_messages = self._steering.model_history_tail(state.run_result_messages)
        raw_metadata = dict(persisted.message_metadata or {})
        turn_message_metadata = self._with_trace_defaults(raw_metadata)
        harness = agent._harness_mode or ""
        actual_model_name = (
            persisted.model_name
            if persisted.model_name and persisted.model_name != harness
            else agent._llm_id
        )
        persisted_turn = await agent._turn_persistence.persist_completed_turn(
            TurnPersistenceInput(
                workspace_id=state.workspace_id,
                chat_id=agent.chat_id,
                user_id=user_id,
                user_message_id=state.user_msg_id,
                started_at=state.turn_started_at,
                effective_prompt=state.effective_prompt,
                user_content_parts=state.user_content_parts,
                runtime_event=state.runtime_event,
                model_messages=model_messages,
                final_content=final_content,
                content_parts=content_parts,
                usage=self._usage.for_turn,
                persisted_usage=persisted.usage,
                service_name=persisted.service_name,
                model_name=actual_model_name,
                finish_reason=persisted.finish_reason,
                message_metadata=turn_message_metadata,
                llm_id=llm_id,
                harness_mode=agent._harness_mode,
                mode=state.mode,
                shell_session=agent._shell_session(),
                shell_session_started=state.prompt_shell_session,
                continues=state.continued.message_id if state.continued is not None else None,
                paused_ms=state.paused_ms,
            )
        )
        await self._steering.acknowledge(require_delivery=True)
        logger.debug(
            "Turn persisted",
            chat_id=agent.chat_id,
            message_id=persisted_turn.committed_message_id,
            request_id=turn_message_metadata.get("request_id"),
            model_name=actual_model_name,
        )
        request_recovery = state.request_recovery
        if request_recovery is not None and request_recovery.journal is not None:
            journal = request_recovery.journal
            await journal.store.update(agent.chat_id, journal.record.request_id, state='completed')
        return persisted_turn
