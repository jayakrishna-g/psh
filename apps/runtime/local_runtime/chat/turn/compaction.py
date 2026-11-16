"""Summarizing a chat's history when its context is nearly full."""

from __future__ import annotations

import uuid
from collections.abc import AsyncGenerator, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import structlog
from pydantic_ai.messages import ModelRequest, SystemPromptPart, UserPromptPart
from pydantic_ai_summarization import (
    ContextManagerCapability,
    async_count_tokens,
    count_tokens_approximately,
)

from local_runtime.chat.turn.events import (
    compaction_event,
    compaction_finished_event,
    compaction_started_event,
    context_usage_event,
    new_compaction_event_id,
)
from local_runtime.chat.turn.recovery import TurnRecovery
from local_runtime.chat.turn.state import TurnState
from local_runtime.chat.turn.usage import TurnUsage
from local_runtime.harness.capabilities.core.compaction_context import (
    collect_compaction_context,
)
from local_runtime.harness.capabilities.core.events import emit_stream_event
from local_runtime.harness.context_manager import DurableContextManagerCapability
from local_runtime.harness.summarizer import RuntimeSummarizationProcessor
from local_runtime.llm.retry_transport import (
    LlmHttpRetryObserverEvent,
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    observe_llm_http_retries,
)
from local_runtime.persistence.chat.history_codec import starts_background_work
from local_runtime.persistence.chat.request_recovery import history_revision

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent

logger = structlog.get_logger(__name__)

def context_capability(
    capabilities: Sequence[Any] | None,
) -> ContextManagerCapability | None:
    return next(
        (c for c in (capabilities or []) if isinstance(c, ContextManagerCapability)),
        None,
    )


async def count_message_tokens(cap: ContextManagerCapability, messages: list[Any]) -> int:
    """``messages`` alone, by the capability's own counter, before calibration."""
    counter = getattr(cap, "token_counter", count_tokens_approximately)
    return int(await async_count_tokens(counter, messages))


def extract_compaction_summary(compacted: list[Any]) -> str | None:
    """Pull the summary text from the first ModelRequest after compact()."""
    if not compacted:
        return None
    first = compacted[0]
    if not isinstance(first, ModelRequest):
        return None
    for part in first.parts:
        if isinstance(part, SystemPromptPart) and "Summary of previous conversation" in (
            part.content or ""
        ):
            return part.content
    return None


async def summarize_history(
    cap: ContextManagerCapability,
    messages: list[Any],
    focus: str | None = None,
    *,
    context_window: int | None,
) -> tuple[list[Any] | None, str | None]:
    if not messages:
        return None, None
    summary_prompt = cap.summary_prompt
    if focus:
        summary_prompt = f"{summary_prompt}\n\nFocus especially on: {focus}"
    processor = RuntimeSummarizationProcessor(
        trigger=("messages", 1),
        keep=getattr(cap, "keep", ("messages", 0)),
        model=cap.summarization_model,
        token_counter=getattr(cap, "token_counter", count_tokens_approximately),
        summary_prompt=summary_prompt,
        max_input_tokens=getattr(cap, "_resolved_max_tokens", context_window),
    )
    async def ignore_summary_retry(_event: LlmHttpRetryObserverEvent) -> None:
        pass

    # Pre-request compaction runs inside the parent model node's retry
    # scope, before its durable checkpoint is prepared. The summarizer is
    # a separate, read-only model request; its attempts and retry events
    # must not affect recovery of the parent request.
    with bind_llm_attempt_budget(LlmRequestAttemptBudget()), observe_llm_http_retries(
        ignore_summary_retry
    ):
        result = await processor.process(messages, force=True)
    if not result.summarized:
        return None, None
    compacted = result.messages
    summary = extract_compaction_summary(compacted)
    if summary is None:
        summary = result.summary
    if not summary or "Error generating summary:" in summary:
        return None, None
    return compacted, summary


async def compact_history(agent: ChatAgent) -> AsyncGenerator[dict[str, Any], None]:
    """Compact existing context without appending or generating a chat turn."""
    assert agent.workspace_id is not None
    workspace_id = agent.workspace_id
    store = agent._message_store
    event_id = f"compaction-manual-{uuid.uuid4().hex}"
    base = {"compaction_id": event_id, "reason": "manual"}
    yield {"type": "compaction_started", **base, "message": "Compacting conversation…"}
    history = list(await store.read_agent_history(
        workspace_id=workspace_id, chat_id=agent.chat_id,
    ))
    if not history:
        yield {"type": "compaction_finished", **base, "status": "skipped",
               "message": "There is no conversation context to compact."}
        return
    cap = context_capability(agent._capabilities)
    if cap is None:
        raise RuntimeError("Compaction is unavailable for this chat.")
    await agent._restore_context_ledger()
    tokens = agent._context_ledger.scale(await count_message_tokens(cap, history))
    _, summary = await agent._summarize_history(cap, history)
    if summary is None:
        raise RuntimeError("Compaction produced no summary; the conversation is unchanged.")
    seq = await store.rotate_segment(
        workspace_id=workspace_id, chat_id=agent.chat_id,
        summary=summary, tokens_summarized=tokens,
        carried_context=await collect_compaction_context(agent._capabilities),
    )
    agent._meta_store.record_compaction(workspace_id=workspace_id, chat_id=agent.chat_id)
    latest = list(await store.read_agent_history(
        workspace_id=workspace_id, chat_id=agent.chat_id,
    ))
    await store.update_latest_segment_context(
        chat_id=agent.chat_id,
        tokens=max(1, agent._context_ledger.total(await count_message_tokens(cap, latest))),
        context_window=agent._context_window, llm_id=agent._llm_id,
        harness_mode=agent._harness_mode, source="manual_compaction",
        breakdown=agent._context_snapshot(),
    )
    yield {"type": "compaction", "summary": summary, "segment_seq": seq,
           "tokens_summarized": tokens}
    yield {"type": "compaction_finished", **base, "status": "completed",
           "message": "Conversation compacted. The next prompt will use the summary."}


@dataclass(frozen=True)
class Rotation:
    """The outcome of summarizing the history into a new segment."""

    rotated: bool
    new_seq: int | None = None
    context_info: dict[str, Any] | None = None
    summary_text: str | None = None
    tokens_summarized: int = 0


_NOT_ROTATED = Rotation(rotated=False)


class TurnCompaction:
    """Compacts the history of a running turn."""

    def __init__(
        self,
        agent: ChatAgent,
        state: TurnState,
        *,
        recovery: TurnRecovery,
        usage: TurnUsage,
    ) -> None:
        self._agent = agent
        self._state = state
        self._recovery = recovery
        self._usage = usage

    def capability(self) -> ContextManagerCapability | None:
        return context_capability(self._agent._capabilities)

    # ------------------------------------------------------------------
    # Measuring, with the chat's ledger
    # ------------------------------------------------------------------

    async def _request_tokens(self, cap: ContextManagerCapability, messages: list[Any]) -> int:
        """A request carrying ``messages``: with the instructions and tools,
        corrected by the provider's count for the last request."""
        return self._agent._context_ledger.total(await count_message_tokens(cap, messages))

    def _trigger_tokens(self) -> int | None:
        agent = self._agent
        return agent._context_ledger.trigger_tokens(agent._context_window, agent._compact_threshold)

    def effective_threshold(self) -> float:
        """The share of the window at which this chat compacts, as measured."""
        agent = self._agent
        trigger = self._trigger_tokens()
        if trigger is None or not agent._context_window:
            return agent._compact_threshold
        return trigger / agent._context_window

    def _compaction_due(self, message_tokens: int) -> bool:
        agent = self._agent
        return agent._context_ledger.compaction_due(
            message_tokens, agent._context_window, agent._compact_threshold
        )

    # ------------------------------------------------------------------
    # Events, bound to this chat's context window
    # ------------------------------------------------------------------

    def started_event(
        self,
        *,
        compaction_id: str,
        reason: str,
        message: str,
        context_tokens_estimate: int | None = None,
    ) -> dict[str, Any]:
        return compaction_started_event(
            compaction_id=compaction_id,
            reason=reason,
            message=message,
            context_window=self._agent._context_window,
            context_tokens_estimate=context_tokens_estimate,
        )

    def finished_event(
        self,
        *,
        compaction_id: str,
        reason: str,
        status: str,
        rotation: Rotation | None = None,
        message: str | None = None,
    ) -> dict[str, Any]:
        return compaction_finished_event(
            compaction_id=compaction_id,
            reason=reason,
            status=status,
            context_window=self._agent._context_window,
            new_seq=rotation.new_seq if rotation is not None else None,
            context_info=rotation.context_info if rotation is not None else None,
            message=message,
        )

    @staticmethod
    def rotated_event(rotation: Rotation) -> dict[str, Any]:
        return compaction_event(
            summary_text=rotation.summary_text,
            tokens_summarized=rotation.tokens_summarized,
            new_seq=rotation.new_seq,
            context_info=rotation.context_info,
        )

    def context_usage_event(
        self,
        *,
        tokens: int,
        fraction: float | None,
        source: str,
        compact_threshold: float | None = None,
    ) -> dict[str, Any]:
        agent = self._agent
        return context_usage_event(
            tokens=tokens,
            context_window=agent._context_window,
            fraction=fraction,
            source=source,
            llm_id=agent._llm_id,
            harness_mode=agent._harness_mode,
            compact_threshold=compact_threshold,
        )

    # ------------------------------------------------------------------
    # Rotation
    # ------------------------------------------------------------------

    async def rotate(
        self,
        *,
        reason: str,
        cap: ContextManagerCapability,
        messages: list[Any] | None = None,
        carry_active_user: bool = True,
        focus: str | None = None,
    ) -> Rotation:
        """Summarize the history into a new segment and continue from it."""
        agent = self._agent
        state = self._state
        store = agent._message_store
        workspace_id = state.workspace_id
        # Everything the run would send but the live prompt; the history
        # already ends with the notes that go before it.
        compact_source = list(state.run_message_history if messages is None else messages)
        tokens_summarized = agent._context_ledger.scale(
            await count_message_tokens(cap, compact_source)
        )
        compacted, summary_text = await agent._summarize_history(cap, compact_source, focus)
        if compacted is None or summary_text is None:
            return _NOT_ROTATED
        # Provider usage reported so far measured the history this rotation
        # replaces; the next request's usage measures the new one.
        state.post_turn_compaction_pending = False

        rotation_args: dict[str, Any] = {
            "workspace_id": workspace_id,
            "chat_id": agent.chat_id,
            "summary": summary_text,
            "tokens_summarized": tokens_summarized,
            "carry_message_id": state.user_msg_id if carry_active_user else None,
            "background_work": starts_background_work(compact_source),
            "carried_context": await collect_compaction_context(agent._capabilities),
        }
        pending = self._recovery.pending_checkpoints()
        if agent._recovery_store is not None and pending:
            # Fingerprint around the rotation under its own chat lock. A
            # write by anyone else on either side of it leaves the
            # checkpoint stale, so recovery still aborts on it.
            revision_hint = pending[0].history_revision
            rotation = await store.rotate_segment_fingerprinted(
                fingerprint=lambda lines: history_revision(lines, like=revision_hint),
                **rotation_args,
            )
            new_seq = rotation.seq
            await self._recovery.rebase(rotation.before, rotation.after)
        else:
            new_seq = await store.rotate_segment(**rotation_args)
        agent._meta_store.record_compaction(
            workspace_id=workspace_id,
            chat_id=agent.chat_id,
        )
        state.active_scratchpad_scope = await agent._bind_active_scratchpad_scope(
            workspace_id, unsaved_refs=list(state.steered_refs.values())
        )
        state.deps.scratchpad = state.active_scratchpad_scope

        # A resumed turn has no live prompt: the prompt carried into the new
        # segment stays in the history the run sends. A live one is left
        # out, as at the start of the turn (``prompt_id``).
        live_prompt = carry_active_user and state.run_user_message is not None
        latest_history = list(
            await store.read_agent_history(
                workspace_id=workspace_id,
                chat_id=agent.chat_id,
                current=agent._turn_context(),
                prompt_id=state.user_msg_id if live_prompt else None,
            )
        )
        context_tokens = await self._request_tokens(cap, latest_history)
        if latest_history and context_tokens <= 0:
            context_tokens = 1
        context_info = await store.update_latest_segment_context(
            chat_id=agent.chat_id,
            tokens=context_tokens,
            context_window=agent._context_window,
            llm_id=agent._llm_id,
            harness_mode=agent._harness_mode,
            source=reason,
            breakdown=agent._context_snapshot(),
        )
        state.run_message_history = latest_history
        state.pre_turn_count = len(state.run_message_history) + (1 if live_prompt else 0)
        return Rotation(
            rotated=True,
            new_seq=new_seq,
            context_info=context_info,
            summary_text=summary_text,
            tokens_summarized=tokens_summarized,
        )

    # ------------------------------------------------------------------
    # Before the first model request
    # ------------------------------------------------------------------

    async def _preflight_candidate(self) -> tuple[ContextManagerCapability, int] | None:
        state = self._state
        context_window = self._agent._context_window
        # A resumed run has no prompt to send after the summary: its active
        # request is the tail of the history, which rotation would leave
        # out. The capability compacts it within the first model request,
        # where the carried request stays in the run.
        if state.run_user_message is None:
            return None
        if not context_window or not state.run_message_history:
            return None
        cap = self.capability()
        if cap is None:
            return None
        active_message = ModelRequest(parts=[UserPromptPart(content=state.effective_prompt or "")])
        message_tokens = await count_message_tokens(cap, [*state.run_message_history, active_message])
        if not self._compaction_due(message_tokens):
            return None
        return cap, self._agent._context_ledger.total(message_tokens)

    async def preflight(self) -> AsyncGenerator[dict[str, Any], None]:
        """Compact before the turn's first request when its prompt won't fit."""
        candidate = await self._preflight_candidate()
        if candidate is None:
            return
        cap, estimated = candidate
        context_window = self._agent._context_window
        reason = "preflight_compaction"
        compaction_id = new_compaction_event_id(reason)
        usage_event = self.context_usage_event(
            tokens=estimated,
            fraction=(estimated / context_window if context_window else None),
            source="preflight_compaction",
            compact_threshold=self.effective_threshold(),
        )
        await self._usage.record_context_usage(usage_event)
        yield usage_event
        yield self.started_event(
            compaction_id=compaction_id,
            reason=reason,
            message="Context is nearly full. Compacting conversation history before continuing...",
            context_tokens_estimate=estimated,
        )
        rotation = await self.rotate(reason=reason, cap=cap)
        if rotation.rotated:
            yield self.rotated_event(rotation)
            yield self.finished_event(
                compaction_id=compaction_id,
                reason=reason,
                status="completed",
                rotation=rotation,
                message="Context compaction complete. Continuing with the compacted context.",
            )
        else:
            yield self.finished_event(
                compaction_id=compaction_id,
                reason=reason,
                status="skipped",
                message="Context compaction was skipped because no summary was produced.",
            )

    # ------------------------------------------------------------------
    # Between model requests (the capability's trigger)
    # ------------------------------------------------------------------

    def install_capability_handler(self) -> None:
        cap = self.capability()
        # Only the durable capability compacts through a handler.
        if isinstance(cap, DurableContextManagerCapability):
            cap.compaction_handler = self._capability_handler

    async def _capability_handler(
        self,
        cap: ContextManagerCapability,
        messages: list[Any],
        tokens_before: int,
        reason: str,
    ) -> list[Any] | None:
        agent = self._agent
        state = self._state
        # A manual `compact_conversation(focus=...)` stashes the focus on the
        # capability; forward it so the summary prompt honors it.
        focus = getattr(cap, "_compact_focus", None)
        # The turn's own messages so far, before the rotation moves
        # pre_turn_count past them.
        turn_messages = list(messages[state.pre_turn_count:])
        compaction_id = new_compaction_event_id(reason)
        await emit_stream_event(
            "compaction_started",
            self.started_event(
                compaction_id=compaction_id,
                reason=reason,
                message="Context is nearly full. Compacting conversation history before the next model request...",
                context_tokens_estimate=tokens_before,
            ),
        )
        try:
            rotation = await self.rotate(
                reason=reason,
                cap=cap,
                messages=messages,
                carry_active_user=True,
                focus=focus,
            )
        except Exception:
            logger.warning(
                "Capability-triggered compaction failed",
                chat_id=agent.chat_id,
                reason=reason,
                exc_info=True,
            )
            await emit_stream_event(
                "compaction_finished",
                self.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="failed",
                    message="Context compaction failed before the next model request.",
                ),
            )
            # The same list tells the capability nothing was compacted.
            return messages

        if not rotation.rotated:
            await emit_stream_event(
                "compaction_finished",
                self.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="skipped",
                    message="Context compaction was skipped because no summary was produced.",
                ),
            )
            return messages

        await emit_stream_event("compaction", self.rotated_event(rotation))
        await emit_stream_event(
            "compaction_finished",
            self.finished_event(
                compaction_id=compaction_id,
                reason=reason,
                status="completed",
                rotation=rotation,
                message="Context compaction complete. Continuing with the compacted context.",
            ),
        )
        # A resumed run has no live prompt: the history read after the
        # rotation already ends with the carried one. The rotation writes
        # only that prompt, so the work the turn resumed with (an approved
        # call and its result, a fallback's checkpoint) is kept for the
        # persisted turn. The request sends the summary in its place.
        if state.run_user_message is None:
            state.compacted_turn_messages.extend(turn_messages)
            return list(state.run_message_history)
        # Keep the carried prompt its own request after the summary, the
        # layout pre_turn_count was set for. A normalized read merges the
        # two, and the run state keeps whatever this hook returns, so the
        # persisted turn would lose its first reply.
        carried = await agent._message_store.read_agent_message(
            workspace_id=state.workspace_id, chat_id=agent.chat_id, message_id=state.user_msg_id,
        )
        return [*state.run_message_history, *carried]

    # ------------------------------------------------------------------
    # After the turn is saved
    # ------------------------------------------------------------------

    async def measure_saved_history(self) -> tuple[dict[str, Any] | None, bool | None]:
        """Count the saved history, record it as the chat's context size.

        Returns the ``context_usage`` event to emit, and whether the history
        is now full enough to compact for the next prompt (``None`` when that
        could not be determined, leaving the decision to the provider usage).
        """
        agent = self._agent
        cap = self.capability()
        if cap is None:
            input_tokens = (self._usage.last or {}).get("input_tokens")
            if input_tokens is not None:
                await self._usage.record_segment_context(input_tokens, source="usage")
            return None, None
        usage_event: dict[str, Any] | None = None
        try:
            latest_history = list(
                await agent._message_store.read_agent_history(
                    workspace_id=self._state.workspace_id,
                    chat_id=agent.chat_id,
                )
            )
            message_tokens = await count_message_tokens(cap, latest_history)
            context_tokens = agent._context_ledger.total(message_tokens)
            if latest_history and context_tokens <= 0:
                context_tokens = 1
            context_window = agent._context_window
            fraction = context_tokens / context_window if context_window else None
            usage_event = self.context_usage_event(
                tokens=context_tokens,
                fraction=fraction,
                source="post_turn_history",
                compact_threshold=self.effective_threshold(),
            )
            await self._usage.record_context_usage(usage_event)
            return usage_event, self._compaction_due(message_tokens)
        except Exception:
            logger.warning(
                "Failed to update chat segment context from final history",
                chat_id=agent.chat_id,
                exc_info=True,
            )
            return usage_event, None

    async def post_turn(
        self, usage_event: dict[str, Any] | None
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Compact the completed turn so the next prompt starts with room."""
        agent = self._agent
        cap = self.capability()
        if cap is None:
            logger.debug(
                "Post-turn preemptive compaction skipped without capability",
                chat_id=agent.chat_id,
            )
            return
        reason = "post_turn_preflight"
        compaction_id = new_compaction_event_id(reason)
        context_tokens_estimate = (usage_event or {}).get("context_tokens_estimate")
        yield self.started_event(
            compaction_id=compaction_id,
            reason=reason,
            message="Context is nearly full. Compacting the completed turn for the next prompt...",
            context_tokens_estimate=context_tokens_estimate
            if context_tokens_estimate is not None
            else (self._usage.last or {}).get("input_tokens"),
        )
        try:
            latest_history = list(
                await agent._message_store.read_agent_history(
                    workspace_id=self._state.workspace_id,
                    chat_id=agent.chat_id,
                )
            )
            rotation = await self.rotate(
                reason=reason,
                cap=cap,
                messages=latest_history,
                carry_active_user=False,
            )
            if rotation.rotated:
                yield self.rotated_event(rotation)
                yield self.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="completed",
                    rotation=rotation,
                    message="Context compaction complete. The next prompt will use the compacted context.",
                )
            else:
                yield self.finished_event(
                    compaction_id=compaction_id,
                    reason=reason,
                    status="skipped",
                    message="Context compaction was skipped because no summary was produced.",
                )
        except Exception:
            logger.warning(
                "Post-turn preemptive compaction failed",
                chat_id=agent.chat_id,
                exc_info=True,
            )
            yield self.finished_event(
                compaction_id=compaction_id,
                reason=reason,
                status="failed",
                message="Post-turn context compaction failed.",
            )
