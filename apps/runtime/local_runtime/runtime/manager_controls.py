"""Owner-validated Manager dispatch, steering and answer transport adapters."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

import structlog
from local_runtime.manager.context import is_background_submission, is_manager_chat_id
from cairnly_sdk.client.session import PendingInteractionKind, StreamSessionState, StreamStatus
from cairnly_sdk.client.ws_protocol import (
    ApprovalDecision,
    ApprovalResponseMessage,
    ElicitationResponseMessage,
    PromptAck,
    PromptMessage,
)

if TYPE_CHECKING:
    from local_runtime.runtime.socket_server import RuntimeSocketIOServer

logger = structlog.get_logger(__name__)


async def submit_manager_feedback(server: RuntimeSocketIOServer, chat_id: str, prompt: str, event: dict[str, Any]) -> dict[str, Any]:
    """Queue a canonical outbox update through normal owner/archive admission."""
    if server.manager is None or not is_manager_chat_id(chat_id):
        raise PermissionError("Worker feedback requires its Manager session")
    owner, _ = await server.manager.store.get_chat_ownership(chat_id)
    await server.manager.manager_thread.require_enabled(owner)
    if not await server.manager.manager_thread.worker_events.trusted(owner, event):
        raise PermissionError("Unverified Manager worker update")
    message = PromptMessage(
        chat_id=chat_id, prompt=prompt, enqueue=True, runtime_event=event,
        submission_id="sub_" + event["event_id"],
    )
    lock = server._prompt_locks.setdefault(chat_id, asyncio.Lock())
    async with lock:
        # Automatic feedback is not a new human Send after Stop. It must
        # leave the held queue held, including an otherwise empty queue.
        ack = await server._submit_prompt_locked("manager-feedback", message, sent_after_stop=False)
    return ack.model_dump(mode="json")


RESUME_PROMPT = (
    "Your background turn was interrupted so you could answer the user. The update it was "
    "handling is earlier in this conversation. This is background work again: finish handling "
    "that update if it still needs anything, within the user's existing instructions, and "
    "publish only what the user needs to know now; otherwise end silently."
)


_superseding: set[str] = set()
# What a turn is told when a person's message declines its open question or approval.
SUPERSEDED = (
    "Not answered: the user sent a new message instead, and it is your next turn. "
    "Read it there; do not ask again or publish anything about this now."
)


async def answer_first(server: RuntimeSocketIOServer, msg: PromptMessage, ack: PromptAck) -> PromptAck:
    """Space Assistant answers a person before its own background work.

    A person's message that queues behind a background turn
    interrupts it, saved as interrupted rather than stopped by the user and
    without holding the queue, so the message runs next. An interrupted worker
    update queues again behind it as a short wakeup with the same verified event;
    the update itself stays in the conversation. A progress check is dropped.

    A message that queues behind an approval declines it, as a new message
    declines an open permission prompt, whether the turn waits for it now or a
    restart left it suspended: that turn ends on the denial, then the message runs.
    """
    if not (
        ack.accepted and ack.disposition == "queued"
        and msg.runtime_event is None and is_manager_chat_id(msg.chat_id)
        and server.manager is not None
        and server.stream_store is not None and server.prompt_queue_store is not None
    ):
        return ack
    state = await server.stream_store.load(msg.chat_id)
    awaiting = state is not None and state.status == StreamStatus.awaiting_client and (
        state.pending_deferred is not None and state.pending_deferred.kind == PendingInteractionKind.approval
    )
    if msg.chat_id not in server._active_chats or awaiting:
        await _supersede_pending_approval(server, msg.chat_id, state)
        return ack
    if ack.duplicate:
        return ack
    try:
        if (
            state is None or state.status in {StreamStatus.done, StreamStatus.error}
            or not is_background_submission(state.submission_id)
            or not await server.manager.request_stop(msg.chat_id, by_user=False)
        ):
            return ack
        event = (state.active_queue_item or {}).get("runtime_event")
        if event and not str(state.submission_id).startswith("sub_manager_check_"):
            await server.prompt_queue_store.enqueue(PromptMessage(
                chat_id=msg.chat_id, prompt=RESUME_PROMPT, runtime_event=event, enqueue=True,
                submission_id="sub_manager_resume_" + state.stream_id,
            ))
            await server._emit_prompt_queue_updated(msg.chat_id)
        logger.info("manager_background_turn_interrupted", chat_id=msg.chat_id, stream_id=state.stream_id)
    except Exception:
        # The message is queued either way; it then waits for the turn.
        logger.warning("Could not interrupt Space Assistant's background turn", chat_id=msg.chat_id, exc_info=True)
    return ack


async def _supersede_pending_approval(
    server: RuntimeSocketIOServer, chat_id: str, state: StreamSessionState | None,
) -> None:
    assert server.manager is not None
    if chat_id in _superseding:
        return
    try:
        workspace_id = await server.manager.chat_repository.get_chat_workspace_id(chat_id)
        pending = await server.manager.message_store.read_pending_approval(
            workspace_id=workspace_id, chat_id=chat_id,
        ) if workspace_id else None
    except Exception:
        logger.warning("Could not read Space Assistant's pending approval", chat_id=chat_id, exc_info=True)
        return
    if pending is None:
        return
    _superseding.add(chat_id)
    decline_all = ApprovalDecision(approved=False, message=SUPERSEDED)
    calls = [call["tool_call_id"] for call in pending.wire_tool_calls if call.get("tool_call_id")]

    async def decline() -> None:
        try:
            # Resuming takes the chat's prompt lock.
            await server.handle_approval_response("manager-superseded", ApprovalResponseMessage(
                request_id=pending.request_id, decisions=dict.fromkeys(calls, decline_all),
            ))
        finally:
            _superseding.discard(chat_id)

    logger.info("manager_approval_superseded", chat_id=chat_id, request_id=pending.request_id)
    server._spawn_task(decline)


async def steer_managed_prompt(
    server: RuntimeSocketIOServer, chat_id: str, queue_id: str, *, promotion_scope: Callable[[], Any],
) -> dict:
    """Manager uses ordinary promotion with a worker ownership recheck."""
    async with server.external_prompts.admission_lock(chat_id):
        return await server._steer_queued_prompt(
            chat_id, queue_id, sid="manager-controls", promotion_scope=promotion_scope, require_running=True,
        )


async def _steer_queued_prompt(
    server: RuntimeSocketIOServer, chat_id: str, queue_id: str, *, sid: str = "",
    promotion_scope: Callable[[], Any] | None = None,
    require_running: bool = False,
) -> dict:
    if server.manager is None:
        return {"steered": False}
    try:
        chat = await server.manager.store.get_chat_by_id(chat_id)
    except KeyError:
        return {"steered": False}
    if chat.status != "active":
        return {"steered": False}
    lock = server._prompt_locks.setdefault(chat_id, asyncio.Lock())
    async with lock:
        if require_running:
            state = await server.stream_store.load(chat_id) if server.stream_store else None
            if chat_id in server._held_queues:
                return {"steered": False, "reason": "queue_held"}
            if (chat_id not in server._active_chats or state is None
                or state.status in {StreamStatus.done, StreamStatus.error}):
                return {"steered": False, "reason": "not_running"}
        queued = await server.prompt_queue_store.list(chat_id) if server.prompt_queue_store else []
        item = next((entry for entry in queued if entry.queue_id == queue_id), None)
        if item is not None:
            from local_runtime.chat.steering import steer_refusal

            try:
                workspace_id = (
                    await server.manager.chat_repository.get_chat_workspace_id(chat_id)
                    if item.scratch_refs else None
                )
                refusal = await steer_refusal(
                    item, scratchpad=getattr(server.manager, "scratchpad", None),
                    workspace_id=workspace_id, chat_id=chat_id,
                )
            except Exception:
                # The client is waiting on this answer; never leave it to time out.
                logger.warning("Could not check a steered prompt", chat_id=chat_id, exc_info=True)
                refusal = ("unavailable", "Could not check this message. Try again.")
            if refusal is not None:
                # The prompt stays queued; it can still run as its own turn.
                reason, message = refusal
                return {"steered": False, "reason": reason, "error": message}
        if promotion_scope is None:
            steered = await server.manager.steering_queue.promote(chat_id, queue_id)
        else:
            # Keep the existing prompt-lock -> workspace-lock order.
            async with promotion_scope():
                steered = await server.manager.steering_queue.promote(chat_id, queue_id)
        if steered:
            server._spawn_task(server._start_next_queued_prompt, sid, chat_id)
        try:
            await server._emit_prompt_queue_updated(chat_id)
            await server._emit_steering_queue_updated(chat_id)
        except Exception:
            logger.warning("Could not publish steering queue state", chat_id=chat_id, exc_info=True)
    if not steered:
        # Not queued any more: it already started, was removed, or is gone.
        return {"steered": False, "reason": "not_queued"}
    return {"steered": True}


async def answer_managed_elicitation(
    server: RuntimeSocketIOServer, chat_id: str, request_id: str, content: dict[str, Any] | None = None, *,
    answers: dict[str, list[str]] | None = None, action: str = "accept",
    response_scope: Callable[[], Any],
    persist_intent: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    delivery_complete: Callable[..., Awaitable[None]],
    expected_stream_id: str | None = None,
    expected_nonce: str | None = None,
) -> dict[str, Any]:
    """Schedule an input answer; never accept a permission decision."""
    import hashlib
    import json

    from cairnly_sdk.client.ws_protocol import QuestionDecision

    if action not in {"accept", "decline", "cancel"}:
        raise ValueError("Unknown question response action.")

    def response_for(state: StreamSessionState | None) -> ElicitationResponseMessage | ApprovalResponseMessage:
        pending = state.pending_deferred if state is not None else None
        if pending is None or pending.request_id != request_id:
            raise ValueError("The worker is no longer waiting for this request.")
        if pending.kind == PendingInteractionKind.elicitation:
            if answers is not None or pending.payload.get("elicitation_id") != request_id:
                raise ValueError("The elicitation request identity or answer channel changed.")
            if action == "accept":
                if pending.payload.get("mode", "form") != "form":
                    raise ValueError("Manager cannot accept URL/OAuth elicitations.")
                schema = pending.payload.get("requested_schema")
                if not isinstance(schema, dict):
                    raise ValueError("The worker form has no valid schema.")
                from jsonschema.validators import validator_for
                from referencing import Registry

                try:
                    validator = validator_for(schema)
                    validator.check_schema(schema)
                    # An unresolved external reference fails closed; form
                    # validation must never fetch a schema from the network.
                    validator(schema, registry=Registry()).validate(content or {})
                except Exception as exc:
                    raise ValueError(f"Worker answer does not match the current form schema: {exc}") from None
            return ElicitationResponseMessage(
                elicitation_id=request_id, content=content, action=action,
            )
        calls = pending.tool_calls
        if (pending.kind != PendingInteractionKind.approval or not calls or content is not None
            or any(call.get("tool_name") != "ask_user_question" for call in calls)):
            raise ValueError("Manager cannot resolve permission approvals or external calls.")
        ids: set[str] = set()
        for call in calls:
            key = call.get("tool_call_id")
            if not isinstance(key, str) or not key or key in ids:
                raise ValueError("The pending question call identity is invalid.")
            ids.add(key)
        if action == "accept" and set(answers or {}) != ids:
            raise ValueError("Answer the exact question call IDs in the current snapshot.")
        return ApprovalResponseMessage(request_id=request_id, decisions={}, answers={
            key: QuestionDecision(answers=(answers or {}).get(key, []), cancelled=action != "accept")
            for key in ids
        })

    async with response_scope():
        state = await server.stream_store.load(chat_id) if server.stream_store else None
        response_for(state)
        assert state is not None
        stream_id = state.stream_id
        assert state.pending_deferred is not None
        nonce = hashlib.sha256(json.dumps(state.pending_deferred.model_dump(mode="json"), sort_keys=True).encode()).hexdigest()
        if (expected_stream_id is not None and expected_stream_id != stream_id
            or expected_nonce is not None and expected_nonce != nonce):
            raise ValueError("The worker question changed before answer recovery.")
        receipt = await persist_intent({
            "chat_id": chat_id, "stream_id": stream_id, "request_id": request_id,
            "nonce": nonce, "content": content, "answers": answers, "action": action,
        })
        intent_id = receipt["intent_id"]

    async def respond() -> None:
        outcome, failure = "pending", None
        try:
            async with response_scope():
                current = await server.stream_store.load(chat_id) if server.stream_store else None
                if current is None or current.stream_id != stream_id:
                    outcome = "stale"
                    return
                current_nonce = hashlib.sha256(json.dumps(
                    current.pending_deferred.model_dump(mode="json") if current.pending_deferred else None,
                    sort_keys=True,
                ).encode()).hexdigest()
                if current_nonce != nonce:
                    outcome = "stale"
                    return
                response = response_for(current)
            # Restart resume belongs to the server, outside the workspace
            # lock and the Manager invocation. Pending intent survives exit.
            if isinstance(response, ElicitationResponseMessage):
                await server.handle_elicitation_response("manager-controls", response)
            else:
                await server.handle_approval_response("manager-controls", response)
            outcome = "delivered"
        except (PermissionError, KeyError) as exc:
            outcome, failure = "blocked", str(exc)
        except ValueError as exc:
            outcome, failure = "stale", str(exc)
        except Exception as exc:
            failure = str(exc)
        finally:
            await delivery_complete(intent_id, outcome, failure)

    scheduled = bool(receipt.get("schedule", True)) and not server._closing
    if scheduled:
        try:
            server._spawn_task(respond)
        except Exception:
            scheduled = False
    if not scheduled and receipt.get("schedule", True):
        await delivery_complete(intent_id, "pending", None)
    return {"accepted": True, "status": "scheduled" if scheduled else receipt.get("state", "pending"),
            "request_id": request_id, "chat_id": chat_id, "intent_id": intent_id}



async def observe_worker_feedback(server: RuntimeSocketIOServer, chat_id: str, event: str, data: dict) -> None:
    if server.manager is None or server.stream_store is None:
        return
    if is_manager_chat_id(chat_id):
        return
    if event not in {"done", "error", "approval_request", "elicitation_request"}:
        return
    try:
        state = await server.stream_store.load(chat_id)
        if state is not None:
            captured = await server.manager.manager_thread.worker_events.observe(state, event, data)
            if captured and not server._closing:
                server._spawn_task(server.manager.manager_thread.worker_events.deliver_current)
    except Exception:
        # Feedback can be reconstructed from the durable stream snapshot.
        # It must never break a worker's terminal/interaction delivery.
        logger.warning("Could not record Manager worker feedback", chat_id=chat_id, exc_info=True)
