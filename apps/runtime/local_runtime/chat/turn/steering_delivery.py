"""Delivering messages steered into a running turn."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

import anyio
import structlog
from pydantic_ai.messages import ModelRequest

from local_runtime.chat.steering import (
    reconcile_persisted_steering,
    steering_entries,
    steering_ids,
    steering_message,
    steering_record,
)
from local_runtime.chat.turn.seed import scratch_content_part
from local_runtime.chat.turn.state import TurnState
from local_runtime.harness.capabilities.core.events import emit_stream_event
from local_runtime.prompts.files import expand_prompt
from local_runtime.scratchpad.schema import LocalPathTarget, ScratchRefInput
from local_runtime.scratchpad.validation import require_ordered_scratch_refs

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent
    from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore

logger = structlog.get_logger(__name__)


class TurnSteering:
    """Adds queued steering to the turn's model requests, and acknowledges it."""

    def __init__(self, agent: ChatAgent, state: TurnState) -> None:
        self._agent = agent
        self._state = state

    @property
    def _queue(self) -> SqliteSteeringQueueStore:
        queue = self._agent._steering_queue
        assert queue is not None  # steering is delivered only from a queue
        return queue

    async def _publish_queue(self) -> None:
        agent = self._agent
        await emit_stream_event(
            "steering_queue_updated",
            {"steering_prompts": await self._queue.list(agent.chat_id)},
        )

    async def apply(self, messages: list[Any], *, history: list[Any] | None = None) -> list[Any]:
        """``HarnessDeps.steering``: append queued steering to ``messages``."""
        agent = self._agent
        state = self._state
        workspace_id = state.workspace_id
        runtime_event = state.runtime_event
        if (not state.active_prompt_tagged and state.run_user_message is not None
                and runtime_event is not None and runtime_event.get("audience") == "model"):
            # This is the graph's newly created prompt, before steering is
            # appended. Preserve its non-authorizing source through replay
            # and checkpoint merges, without inspecting its XML text.
            active = messages[-1]
            active.metadata = {**(active.metadata or {}), "runtime_user_prompts": []}
            # pydantic-ai 2 keeps earlier capabilities' rewrites of this
            # list request-only, so its last request can be a copy of the
            # run's. Tag the run's own too: it is what persists and what
            # auto review reads to tell the user's words from the runtime's.
            if history and history[-1] is not active and isinstance(history[-1], ModelRequest):
                history[-1].metadata = {**(history[-1].metadata or {}), "runtime_user_prompts": []}
            state.active_prompt_tagged = True
        queue = agent._steering_queue
        if queue is None:
            return messages
        if not state.steering_reconciled:
            delivered = await reconcile_persisted_steering(
                queue, agent._message_store, workspace_id=workspace_id, chat_id=agent.chat_id,
            )
            state.steering_reconciled = True
            if delivered:
                await self._publish_queue()
        listener = agent._task_listener
        if listener is not None and listener.has_listeners(agent.chat_id):
            await listener.observe(
                agent.chat_id, agent._backend, agent.notification_task_snapshots()
            )
        existing_entries = {
            entry["event_id"]: entry for message in messages for entry in steering_entries(message)
        }
        existing = set(existing_entries)
        queued_rows = await queue.rows(agent.chat_id)
        applied_steering = state.applied_steering
        # An approval/recovery resume already contains these inputs. Keep
        # their durable projection even if they merge into the user prefix.
        for row in queued_rows:
            if row.id in existing:
                applied_steering.setdefault(row.id, steering_message(
                    row, prompt=existing_entries[row.id].get("model_prompt"),
                ))
        rows = [row for row in queued_rows if row.id not in existing]
        applied_ids = []
        for row in rows:
            try:
                refs = [ScratchRefInput.model_validate(ref) for ref in row.payload.get("scratch_refs", [])]
                if refs:
                    await self._claim_refs(row, refs)
                message = applied_steering.get(row.id)
                if message is None:
                    prompt = row.payload.get("prompt", "")
                    if row.payload["steering_source"] == "user":
                        prompt = await asyncio.to_thread(
                            expand_prompt, getattr(agent.workspace, "workspace_root", None), prompt,
                        )
                    message = steering_message(row, prompt=prompt)
            except _ClaimFailed as failure:
                await self._reject(row, failure.error, refs=refs, claim_reserved=failure.claim_reserved)
                continue
            except Exception as error:
                await self._reject(row, error, refs=None, claim_reserved=False)
                continue
            messages.append(message)
            applied_ids.append(row.id)
            # A context rotation can remove the in-flight request from the
            # model history. Retain the exact guidance, without publishing
            # another delivery or claiming its attachments again.
            if row.id not in applied_steering:
                applied_steering[row.id] = message
                await emit_stream_event("steering_applied", {"message": steering_record(row)})
        if applied_ids:
            await queue.mark_applied(agent.chat_id, applied_ids)
            await self._publish_queue()
        return messages

    async def _claim_refs(self, row: Any, refs: list[ScratchRefInput]) -> None:
        """Claim a steered row's scratchpad references into the chat."""
        agent = self._agent
        state = self._state
        workspace_id = state.workspace_id
        scratchpad = agent._scratchpad
        claim_reserved = False
        try:
            if scratchpad is None:
                raise RuntimeError("Scratchpad is unavailable in this runtime")
            require_ordered_scratch_refs(row.payload.get("prompt", ""), refs)
            draft_id = row.payload.get("scratch_draft_id")
            submission_id = row.payload.get("submission_id")
            already_applied = row.id in state.applied_steering
            if already_applied:
                parts = row.payload.get("steering_content_parts", [])
            elif draft_id:
                claim_reserved = True
                claimed = await scratchpad.claim(
                    draft_id,
                    workspace_id,
                    agent.chat_id,
                    refs,
                    user_message_id=row.id,
                    submission_id=submission_id,
                )
                parts = [
                    scratch_content_part(claimed.references[ref.ref_id], order=index)
                    for index, ref in enumerate(refs)
                ]
            else:
                resolved = await scratchpad.resolve_chat_refs(
                    workspace_id, agent.chat_id, refs
                )
                parts = [
                    scratch_content_part(ref, order=index) for index, ref in enumerate(resolved)
                ]
            if not already_applied:
                await self._queue.prepare_content(row, parts)
            if draft_id and not already_applied:
                await scratchpad.finalize_claim(
                    draft_id,
                    workspace_id,
                    agent.chat_id,
                    refs,
                    user_message_id=row.id,
                    submission_id=submission_id,
                )
                claim_reserved = False
            deps = state.deps
            identities = {
                ref.ref_id: ScratchRefInput(scratch_type=ref.scratch_type, ref_id=ref.ref_id)
                for ref in (deps.scratchpad.references if deps.scratchpad is not None else [])
            }
            identities.update({ref.ref_id: ref for ref in refs})
            state.steered_refs.update({ref.ref_id: ref for ref in refs})
            scope = await scratchpad.bind_chat(
                workspace_id, agent.chat_id, list(identities.values())
            )
            configure = getattr(agent._backend, "set_scratchpad_input_projection", None)
            if callable(configure):
                configure(
                    files=[],
                    directories=[
                        ref.local_path for ref in scope.references
                        if ref.local_path is not None and isinstance(ref.target, LocalPathTarget)
                    ],
                )
            deps.scratchpad = scope
        except Exception as error:
            raise _ClaimFailed(error, claim_reserved=claim_reserved) from error

    async def _reject(
        self,
        row: Any,
        error: BaseException,
        *,
        refs: list[ScratchRefInput] | None,
        claim_reserved: bool,
    ) -> None:
        """Reject one steered input, leaving every later request unaffected."""
        agent = self._agent
        workspace_id = self._state.workspace_id
        # Reject only this input. Keeping its identity makes retries
        # idempotent without poisoning every subsequent model request.
        try:
            await self._queue.mark_failed(agent.chat_id, row.id)
        finally:
            if claim_reserved:
                # Only a claim of these references can be reserved.
                assert agent._scratchpad is not None and refs is not None
                try:
                    with anyio.CancelScope(shield=True):
                        await agent._scratchpad.rollback_claim(
                            row.payload.get("scratch_draft_id"), workspace_id, agent.chat_id, refs,
                            user_message_id=row.id,
                            submission_id=row.payload.get("submission_id"),
                        )
                except Exception:
                    logger.exception("Could not roll back rejected steered attachment", chat_id=agent.chat_id)
        record = steering_record(row)
        record.update(
            role="status", content_parts=None,
            content=f"Could not apply steered message: {record['content']}\n\n{str(error)[:1000]}",
        )
        record["metadata"].update(kind="steering_failure", error=str(error)[:1000])
        await agent._message_store.append_runtime_activity(
            workspace_id=workspace_id, chat_id=agent.chat_id, record=record,
        )
        await emit_stream_event("steering_applied", {"message": record})
        await self._publish_queue()

    async def acknowledge(self, *, require_delivery: bool = False) -> None:
        """Drop the steering the saved turn delivered from the queue."""
        agent = self._agent
        queue = agent._steering_queue
        if queue is None:
            return
        queued = {row.id for row in await queue.rows(agent.chat_id)}
        if not queued:
            return
        applied_steering = self._state.applied_steering
        delivered = await agent._message_store.find_steering_event_ids(
            workspace_id=self._state.workspace_id, chat_id=agent.chat_id,
            wanted=queued | set(applied_steering),
        )
        await queue.acknowledge(agent.chat_id, sorted(queued & delivered))
        await self._publish_queue()
        missing = set(applied_steering) - delivered
        if require_delivery and missing:
            logger.error(
                "Steering delivery was not persisted; stopping automatic continuation",
                chat_id=agent.chat_id, steering_ids=sorted(missing),
            )
            raise RuntimeError(
                "Unable to persist steering delivery. Automatic continuation stopped; "
                "pending updates are retained for retry."
            )

    def model_history_tail(self, messages: list[Any] | None) -> list[Any]:
        """The turn's part of ``messages``, with steering a rotation dropped."""
        state = self._state
        tail = [
            *state.compacted_turn_messages,
            *(messages[state.pre_turn_count:] if messages else []),
        ]
        present = set(steering_ids(tail))
        return [
            message for key, message in state.applied_steering.items() if key not in present
        ] + tail


class _ClaimFailed(Exception):
    """A steered row's references could not be claimed.

    ``claim_reserved`` says whether the draft claim it reserved is still
    held, and so must be rolled back.
    """

    def __init__(self, error: Exception, *, claim_reserved: bool) -> None:
        super().__init__(str(error))
        self.error = error
        self.claim_reserved = claim_reserved
