"""Where a turn starts: a newly committed prompt, or a resumed one."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator
from typing import TYPE_CHECKING, Any

import anyio
import structlog
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, UserPromptPart
from pydantic_ai.tools import ToolDenied
from cairnly_sdk.chat import ScratchRefPart
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage

from local_runtime.chat.durable_model_request import RecoveryAborted
from local_runtime.chat.turn.state import TurnRequest, TurnSeed
from local_runtime.harness.tools.approval import (
    USER_AWAY_MESSAGE,
    build_deferred_results_from_calls,
)
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.request_recovery import (
    RecoveryCheckpoint,
    conversation_revision,
)
from local_runtime.prompts.files import expand_prompt
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.schema import ScratchRef
from local_runtime.scratchpad.validation import require_ordered_scratch_refs

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent

logger = structlog.get_logger(__name__)


def scratch_content_part(item: ScratchRef, *, order: int) -> dict[str, Any]:
    """Convert manifest-authoritative metadata to the shared UI contract."""

    return ScratchRefPart.model_validate(
        {
            "type": "scratch_ref",
            "scratch_type": item.scratch_type.value,
            "ref_id": item.ref_id,
            "token": item.token,
            "provider_id": item.provider_id,
            "display_name": item.display_name,
            "target": item.target.model_dump(mode="json"),
            **(
                {"annotation": item.annotation.model_dump(mode="json")}
                if item.annotation is not None
                else {}
            ),
            "order": order,
        }
    ).model_dump(mode="json")


def _prompt_committed(
    user_message_id: str,
    submission_id: str | None,
    *,
    queue_id: str | None,
    user_content_parts: list[dict[str, Any]],
    duplicate: bool = False,
) -> dict[str, Any]:
    return {
        "type": "prompt_committed",
        "user_message_id": user_message_id,
        "submission_id": submission_id,
        **({"duplicate": True} if duplicate else {}),
        **({"user_content_parts": user_content_parts} if queue_id else {}),
    }


class TurnSeeder:
    """Builds the ``TurnSeed`` for one ``TurnRequest``."""

    def __init__(self, agent: ChatAgent, workspace_id: str) -> None:
        self._agent = agent
        self._workspace_id = workspace_id

    # ------------------------------------------------------------------
    # Resumes
    # ------------------------------------------------------------------

    async def from_model_request(self, record: RecoveryCheckpoint) -> TurnSeed:
        """Resume a model request from its recovery checkpoint.

        Raises ``RecoveryAborted`` when anything the request was made with has
        changed since the checkpoint was taken.
        """
        agent = self._agent
        current = await agent._recovery_store.get(agent.chat_id) if agent._recovery_store else None
        revision = await conversation_revision(
            agent._message_store, self._workspace_id, agent.chat_id, like=record.history_revision,
        )
        if ((agent._llm_is_user_configured and not agent._custom_recovery_fingerprint)
                or record.payload.get("custom_recovery_fingerprint") != agent._custom_recovery_fingerprint
                or current is None or current.request_id != record.request_id
                or current.claimed_by != agent._recovery_owner or not current.recoverable
                or record.workspace_id != self._workspace_id or record.llm_id != agent._llm_id
                or revision != record.history_revision
                or record.payload.get('user_id') != agent._user_id
                or record.payload.get('harness_mode') != agent._harness_mode
                or (record.payload.get('composer_preferences') is not None
                    and (agent._composer_prefs is None or agent._composer_prefs.model_dump(mode='json')
                         != record.payload['composer_preferences']))):
            raise RecoveryAborted('Conversation changed since its recovery checkpoint')
        # ``current`` is the same request, read with its message history.
        payload = current.payload
        return TurnSeed(
            user_msg_id=record.user_message_id,
            turn_started_at=payload['turn_started_at'],
            effective_prompt=payload['effective_prompt'],
            pre_turn_count=payload['pre_turn_count'],
            user_content_parts=payload['user_content_parts'],
            mode=payload['mode'],
            run_message_history=agent._message_store.load_messages(payload['messages']),
            run_user_message=None,
            runtime_event=None,
        )

    async def from_approval(
        self, response: ApprovalResponseMessage, *, mode: str
    ) -> TurnSeed | None:
        """Reconstruct the run seed for a suspended-approval resume from disk.

        ``None`` if there is no matching checkpoint. The history is
        ``committed + deferred_tail`` so it ends in the unprocessed
        ``ModelResponse`` that pydantic-ai needs to apply the deferred results.
        """
        agent = self._agent
        store = agent._message_store
        pending = await store.read_pending_approval(
            workspace_id=self._workspace_id, chat_id=agent.chat_id
        )
        if pending is None or pending.request_id != response.request_id:
            return None
        deferred_tail = store.load_messages(pending.deferred_messages)
        # Only the *actually deferred* calls need results. The tail is the whole
        # turn, so it also holds earlier tool calls that already ran (each with a
        # ToolReturnPart). ``wire_tool_calls`` is exactly ``requests.approvals +
        # requests.calls`` — the deferred set — so filter to those ids. Handing
        # pydantic-ai results for already-executed calls raises "Tool call results
        # need to be provided for all deferred tool calls" (it expects exactly the
        # last ModelResponse's unprocessed calls).
        deferred_ids = {
            c.get("tool_call_id") for c in pending.wire_tool_calls if c.get("tool_call_id")
        }
        tool_calls = [
            part
            for msg in deferred_tail
            if isinstance(msg, ModelResponse)
            for part in msg.parts
            if isinstance(part, ToolCallPart) and part.tool_call_id in deferred_ids
        ]
        if not tool_calls:
            return None
        committed = list(
            await store.read_agent_history(
                workspace_id=self._workspace_id,
                chat_id=agent.chat_id,
                current=agent._turn_context(),
            )
        )
        results = build_deferred_results_from_calls(tool_calls, response)
        for call in pending.wire_tool_calls:
            if call.get('tool_name') == 'ask_user_question' and call.get('question_timed_out'):
                results.approvals[call['tool_call_id']] = ToolDenied(message=USER_AWAY_MESSAGE)
        return TurnSeed(
            user_msg_id=pending.user_message_id or "",
            turn_started_at=pending.created_at,
            effective_prompt="",
            pre_turn_count=len(committed),
            user_content_parts=list(pending.user_content_parts),
            run_message_history=[*committed, *deferred_tail],
            run_user_message=None,
            mode=mode,
            runtime_event=None,
            deferred_results=results,
        )

    async def from_elicitation(
        self, user_message_id: str, *, mode: str
    ) -> TurnSeed | None:
        """Reconstruct a replay seed from the already-committed user turn."""
        agent = self._agent
        store = agent._message_store
        line = await store.read_active_message_line(
            workspace_id=self._workspace_id,
            chat_id=agent.chat_id,
            message_id=user_message_id,
        )
        if line is None:
            return None
        history = list(
            await store.read_agent_history(
                workspace_id=self._workspace_id,
                chat_id=agent.chat_id,
                current=agent._turn_context(),
            )
        )
        if not history or not isinstance(history[-1], ModelRequest):
            return None

        def seed(prompt: Any, parts: list[dict[str, Any]]) -> TurnSeed:
            return TurnSeed(
                user_msg_id=user_message_id,
                turn_started_at=line.get("ts"),
                effective_prompt=str(prompt or ""),
                pre_turn_count=len(history),
                user_content_parts=parts,
                run_message_history=history,
                run_user_message=None,
                mode=mode,
                runtime_event=None,
            )

        event = (line.get("ui") or {}).get("runtime_event")
        if (
            isinstance(event, dict)
            and event.get("audience") == "model"
            and event.get("kind") == "steering_wakeup"
        ):
            # Resume from the durable model input, rather than its readable
            # status marker in the visible transcript.
            prompt_content = next(
                (
                    part["content"]
                    for part in (line.get("payload") or {}).get("parts", [])
                    if part.get("part_kind") == "user-prompt"
                ),
                "",
            )
            return seed(prompt_content, [])
        records = load_for_ui([line], chat_id=agent.chat_id)
        if not records or records[-1].get("role") not in {"user", "status"}:
            return None
        user = records[-1]
        prompt_content = user.get("content")
        if user.get("metadata", {}).get("kind") == "runtime_event":
            part = history[-1].parts[0]
            assert isinstance(part, UserPromptPart)  # as the runtime event wrote it
            prompt_content = part.content
        return seed(prompt_content, list(user.get("content_parts") or []))

    # ------------------------------------------------------------------
    # A new prompt
    # ------------------------------------------------------------------

    async def commit_prompt(
        self, request: TurnRequest, seeded: list[TurnSeed]
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Durably commit a new prompt, yielding its ``prompt_committed``.

        The seed is appended to ``seeded``; nothing is appended when the
        submission was already committed by an earlier transport attempt, which
        this re-acknowledges and ends with ``done`` instead.
        """
        agent = self._agent
        workspace_id = self._workspace_id
        store = agent._message_store
        scratchpad = agent._scratchpad
        submission_id = request.submission_id
        submission_payload_hash = request.submission_payload_hash
        queue_id = request.queue_id
        mode = request.mode
        if (submission_id is None) != (submission_payload_hash is None):
            raise ValueError("Submission ID and payload hash must be provided together.")
        if submission_id is not None and submission_payload_hash is not None:
            durable_submission = await store.find_submission(
                workspace_id=workspace_id,
                chat_id=agent.chat_id,
                submission_id=submission_id,
            )
            if durable_submission is not None:
                durable_message_id, durable_payload_hash = durable_submission
                if durable_payload_hash != submission_payload_hash:
                    raise ScratchpadError(
                        "submission_id_conflict",
                        "Submission ID was already used for a different prompt",
                        status_code=409,
                    )
                # A previous transport attempt crossed the durable boundary.
                # Re-emit its identity for this new stream and terminate
                # without claiming again, mutating history, or invoking the
                # model a second time.
                user_content_parts: list[dict[str, Any]] = []
                if queue_id:
                    durable_line = await store.read_active_message_line(
                        workspace_id=workspace_id,
                        chat_id=agent.chat_id,
                        message_id=durable_message_id,
                    )
                    if durable_line is not None:
                        user_content_parts = store.extract_user_scratch_refs(
                            durable_line, message_id=durable_message_id,
                        )
                yield _prompt_committed(
                    durable_message_id,
                    submission_id,
                    queue_id=queue_id,
                    user_content_parts=user_content_parts,
                    duplicate=True,
                )
                yield {"type": "done", "duplicate": True}
                return

        incoming_scratch_parts: list[dict[str, Any]] = []
        incoming_refs = list(request.scratch_refs or [])
        scratch_draft_id = request.scratch_draft_id
        reserved_user_message_id = store.reserve_user_message_id()
        scratch_claim_reserved = False
        if incoming_refs:
            if scratchpad is None:
                raise RuntimeError("Scratchpad is unavailable in this runtime")
            require_ordered_scratch_refs(request.prompt or "", incoming_refs)
            if scratch_draft_id:
                claimed = await scratchpad.claim(
                    scratch_draft_id,
                    workspace_id,
                    agent.chat_id,
                    incoming_refs,
                    user_message_id=reserved_user_message_id,
                    submission_id=submission_id,
                )
                scratch_claim_reserved = True
                incoming_scratch_parts = [
                    scratch_content_part(
                        claimed.references[identity.ref_id],
                        order=index,
                    )
                    for index, identity in enumerate(incoming_refs)
                ]
            else:
                resolved = await scratchpad.resolve_chat_refs(
                    workspace_id,
                    agent.chat_id,
                    incoming_refs,
                )
                incoming_scratch_parts = [
                    scratch_content_part(item, order=index)
                    for index, item in enumerate(resolved)
                ]
        try:
            prepared_turn = await agent._turn_persistence.prepare_turn(
                workspace_id=workspace_id,
                chat_id=agent.chat_id,
                prompt=request.prompt,
                runtime_event=request.runtime_event,
                mode=mode,
                parent_message_id=request.parent_message_id,
                images=request.images if mode == "append" else None,
                queue_id=queue_id if mode == "append" else None,
                scheduled_task=request.scheduled_task if mode == "append" else None,
                scratch_refs=incoming_scratch_parts,
                user_message_id=reserved_user_message_id,
                submission_id=submission_id,
                submission_payload_hash=submission_payload_hash,
                current=agent._turn_context(),
            )
        except BaseException as turn_error:
            durable_user_message = False
            reconciliation_error: BaseException | None = None
            try:
                with anyio.CancelScope(shield=True):
                    durable_user_message = await store.has_message_id(
                        workspace_id,
                        agent.chat_id,
                        reserved_user_message_id,
                    )
                    if (
                        durable_user_message
                        and scratch_claim_reserved
                        and scratch_draft_id
                        and scratchpad is not None
                    ):
                        await scratchpad.finalize_claim(
                            scratch_draft_id,
                            workspace_id,
                            agent.chat_id,
                            incoming_refs,
                            user_message_id=reserved_user_message_id,
                            submission_id=submission_id,
                        )
                    elif (
                        not durable_user_message
                        and scratch_claim_reserved
                        and scratch_draft_id
                        and scratchpad is not None
                    ):
                        await scratchpad.rollback_claim(
                            scratch_draft_id,
                            workspace_id,
                            agent.chat_id,
                            incoming_refs,
                            user_message_id=reserved_user_message_id,
                            submission_id=submission_id,
                        )
            except BaseException as exc:
                reconciliation_error = exc
                logger.exception(
                    "Failed to reconcile Scratchpad claim after turn preparation error",
                    chat_id=agent.chat_id,
                    user_message_id=reserved_user_message_id,
                )
            if durable_user_message:
                # The prompt reached its durable acceptance boundary even
                # though history reconstruction or claim finalization
                # failed afterward. Emit this before propagating either
                # error so clients never roll back an accepted prompt.
                yield _prompt_committed(
                    reserved_user_message_id,
                    submission_id,
                    queue_id=queue_id,
                    user_content_parts=incoming_scratch_parts,
                )
            if reconciliation_error is not None:
                if reconciliation_error is turn_error:
                    raise
                raise reconciliation_error from turn_error
            raise
        user_msg_id = prepared_turn.user_message_id
        user_content_parts = list(prepared_turn.user_content_parts)
        if scratch_claim_reserved and scratch_draft_id and scratchpad is not None:
            # The exact user line and structured sidecar are durable.  Now
            # install the reservation into draft/Chat manifests; a crash
            # here leaves the journal for startup recovery.
            try:
                with anyio.CancelScope(shield=True):
                    await scratchpad.finalize_claim(
                        scratch_draft_id,
                        workspace_id,
                        agent.chat_id,
                        incoming_refs,
                        user_message_id=user_msg_id,
                        submission_id=submission_id,
                    )
            except BaseException:
                # The prompt/sidecar is already durable. A pending claim
                # journal is recovered idempotently on restart, so signal
                # acceptance before terminating this turn. The model must
                # not run against an incompletely finalized projection.
                yield _prompt_committed(
                    user_msg_id,
                    submission_id,
                    queue_id=queue_id,
                    user_content_parts=user_content_parts,
                )
                raise
        # Client acceptance boundary: the exact history line, structured
        # Scratchpad sidecar, and (when present) claim manifests agree.
        # Model projection and provider reauthorization happen afterward.
        yield _prompt_committed(
            user_msg_id,
            submission_id,
            queue_id=queue_id,
            user_content_parts=user_content_parts,
        )
        effective_prompt = prepared_turn.effective_prompt
        # Expand only after the client's durable acceptance acknowledgement.
        # A resumed turn's hidden prompt is the runtime's own text.
        if mode != "continue":
            effective_prompt = await asyncio.to_thread(
                expand_prompt,
                getattr(agent.workspace, "workspace_root", None),
                effective_prompt,
            )
        seeded.append(
            TurnSeed(
                user_msg_id=user_msg_id,
                turn_started_at=prepared_turn.started_at,
                effective_prompt=effective_prompt,
                pre_turn_count=prepared_turn.pre_turn_count,
                user_content_parts=user_content_parts,
                run_message_history=list(prepared_turn.message_history),
                run_user_message=_run_user_message(effective_prompt, request),
                mode=mode,
                runtime_event=prepared_turn.runtime_event,
            )
        )


def _run_user_message(effective_prompt: str, request: TurnRequest) -> Any:
    """The prompt the model run sends, with any attached images.

    Images are sent in append mode only; edit/regenerate don't carry new
    images — they replay content.
    """
    images = request.images
    if not (images and request.mode == "append"):
        return effective_prompt
    from pydantic_ai.messages import ImageUrl as _ImageUrl

    message: list[Any] = []
    if effective_prompt:
        message.append(effective_prompt)
    message.extend(
        _ImageUrl(url=img["url"], media_type=img.get("media_type", "image/jpeg"))
        for img in images
    )
    return message
