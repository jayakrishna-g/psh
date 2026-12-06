"""Turn preparation and persistence for ChatAgent."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import structlog
from pydantic_ai.messages import ModelResponse
from cairnly_sdk.chat.content_parts import ScratchRefPart

from local_runtime.chatlifecycle.controller import ChatLifecycleController
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.manager.context import is_manager_chat_id, observation_only
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.history_codec import (
    ContinuableTurn,
    TurnContext,
    continuable_turn,
    continues,
    seal_dangling_tool_calls,
)
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.chat.turn_notes import (
    STOPPED_FINISH_REASONS,
    local_zone_name,
    turn_resumed_note,
)
from local_runtime.schemas.storage import (
    PersistedTurn,
    PreparedTurn,
    TurnPersistenceInput,
)
from local_runtime.scratchpad.schema import find_scratch_tokens

logger = structlog.get_logger(__name__)

_ERROR_HISTORY_MAX_CHARS = 1200


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat()


def _sanitize_error_for_history(error: str | None) -> str | None:
    """Return a compact, credential-redacted error suitable for persistence."""
    if not error:
        return None
    import re

    text = " ".join(str(error).split())
    patterns = (
        re.compile(r"(?i)\bauthorization\s*:\s*bearer\s+[^\s,'\"}]+"),
        re.compile(r"(?i)\bbearer\s+[a-z0-9._~+/=-]{8,}"),
        re.compile(r"(?i)\b(api[_-]?key|token|secret)\b\s*[:=]\s*['\"]?[^'\"\s,}]+"),
    )
    for pattern in patterns:
        text = pattern.sub("[redacted credential]", text)
    if len(text) > _ERROR_HISTORY_MAX_CHARS:
        text = text[:_ERROR_HISTORY_MAX_CHARS].rstrip() + "..."
    return text


def _validated_scratch_refs(
    values: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    validated: list[dict[str, Any]] = []
    for value in values or []:
        if not isinstance(value, dict):
            continue
        try:
            validated.append(ScratchRefPart.model_validate(value).model_dump(mode="json"))
        except Exception:
            # Corrupt legacy sidecars must not make a transcript unreadable;
            # their literal prompt tokens remain plain text.
            continue
    return validated


def _scratch_refs_present_in_prompt(
    values: list[dict[str, Any]],
    prompt: str,
) -> list[dict[str, Any]]:
    """Keep only trusted sidecars whose canonical token remains in the text.

    This is primarily the compatibility path for inline edits, whose textarea
    can preserve or remove existing tokens but cannot mint new structured
    Scratchpad metadata. The metadata is still the authority: a manually
    typed token with no matching sidecar is never promoted to a reference.
    """

    token_positions = {
        identity.token: start for start, _end, identity in find_scratch_tokens(prompt)
    }
    positioned: list[tuple[int, dict[str, Any]]] = []
    for value in values:
        token = value.get("token")
        if not isinstance(token, str):
            continue
        position = token_positions.get(token)
        if position is not None:
            positioned.append((position, value))
    positioned.sort(key=lambda entry: entry[0])
    return [{**value, "order": order} for order, (_position, value) in enumerate(positioned)]


class ChatTurnPersistenceService:
    """Owns chat history writes and persistence lifecycle transitions."""

    def __init__(
        self,
        *,
        message_store: MessageStore,
        chat_meta_store: ChatMetaStore,
        lifecycle_controller: ChatLifecycleController,
        state_getter: Callable[[], ChatLifecycleState],
    ) -> None:
        self._message_store = message_store
        self._meta_store = chat_meta_store
        self._lifecycle = lifecycle_controller
        self._state_getter = state_getter

    async def prepare_turn(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        prompt: str | None,
        mode: str,
        parent_message_id: str | None,
        images: list[dict[str, Any]] | None = None,
        queue_id: str | None = None,
        scheduled_task: dict[str, Any] | None = None,
        scratch_refs: list[dict[str, Any]] | None = None,
        user_message_id: str | None = None,
        submission_id: str | None = None,
        submission_payload_hash: str | None = None,
        runtime_event: dict[str, Any] | None = None,
        current: TurnContext | None = None,
    ) -> PreparedTurn:
        raw_prompt = prompt or ""
        clean_prompt = raw_prompt.strip()
        started_at = _utcnow_iso()
        trusted_scratch_refs = _validated_scratch_refs(scratch_refs)
        reserved_message_id = user_message_id or self._message_store.reserve_user_message_id()
        # The zone the prompt was sent in: the model's notice of the time uses
        # it, and it keeps that notice the same if the user moves later.
        zone = local_zone_name()
        zone_meta = {"tz": zone} if zone else {}
        if (submission_id is None) != (submission_payload_hash is None):
            raise ValueError("Submission ID and payload hash must be provided together.")
        submission_meta: dict[str, Any] = (
            {
                "submission_id": submission_id,
                "submission_payload_hash": submission_payload_hash,
            }
            if submission_id is not None and submission_payload_hash is not None
            else {}
        )
        if is_manager_chat_id(chat_id):
            # Runtime-owned authority survives new submission IDs, repeated
            # retries, and recovery after the original turn was replaced.
            submission_meta["message_metadata"] = {"manager_observation_only": observation_only.get()}
        if mode == "regenerate":
            if not parent_message_id:
                raise ValueError("Regenerate requires a parent_message_id.")
            target = await self._message_store.read_active_message_line(
                workspace_id=workspace_id,
                chat_id=chat_id,
                message_id=parent_message_id,
            )
            if target is None:
                raise ValueError(
                    f"Regenerate target {parent_message_id!r} yielded no dropped lines."
                )
            existing = self._message_store.extract_user_prompt_content(target, message_id=parent_message_id)
            if existing is None:
                raise ValueError(
                    "Regenerate target is not a user turn — can only regenerate against "
                    "a user message."
                )
            dropped_ui = target.get("ui") if isinstance(target, dict) else None
            regenerated_refs = self._message_store.extract_user_scratch_refs(target, message_id=parent_message_id)
            trusted_scratch_refs = _scratch_refs_present_in_prompt(
                _validated_scratch_refs(regenerated_refs),
                existing,
            )
            try:
                await self._message_store.replace_user_turn_from_message(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    target_message_id=parent_message_id,
                    message_id=reserved_message_id,
                    content=existing,
                    ui_meta={
                        "created_at": started_at,
                        **zone_meta,
                        "regenerated_from": parent_message_id,
                        **({"runtime_event": dropped_ui["runtime_event"]}
                           if isinstance(dropped_ui, dict) and dropped_ui.get("runtime_event") else {}),
                        # The same instructions again: still the scheduled
                        # task's (an edit is the user's own words instead).
                        **({"scheduled_task": dropped_ui["scheduled_task"]}
                           if isinstance(dropped_ui, dict) and isinstance(dropped_ui.get("scheduled_task"), dict)
                           else {}),
                        **submission_meta,
                        **({"scratch_refs": trusted_scratch_refs} if trusted_scratch_refs else {}),
                    },
                    created_at=started_at,
                )
            except KeyError as exc:
                raise ValueError(
                    f"Regenerate target {parent_message_id!r} yielded no dropped lines."
                ) from exc
            user_message_id = reserved_message_id
            effective_prompt = existing
            runtime_event = dropped_ui.get("runtime_event") if isinstance(dropped_ui, dict) else None
        elif mode == "edit":
            if not parent_message_id:
                raise ValueError("Edit requires a parent_message_id.")
            if not clean_prompt:
                raise ValueError("Edit requires replacement prompt content.")
            target = await self._message_store.read_active_message_line(
                workspace_id=workspace_id,
                chat_id=chat_id,
                message_id=parent_message_id,
            )
            if target is None or self._message_store.extract_user_prompt_content(target, message_id=parent_message_id) is None:
                raise ValueError("Edit target is not a user turn — can only edit a user message.")
            if (target.get("ui") or {}).get("runtime_event", {}).get("audience") == "model":
                raise ValueError("Cannot edit a runtime event as a user message.")
            if not trusted_scratch_refs:
                prior_refs = self._message_store.extract_user_scratch_refs(target, message_id=parent_message_id)
                trusted_scratch_refs = _scratch_refs_present_in_prompt(
                    _validated_scratch_refs(prior_refs),
                    raw_prompt,
                )
            try:
                await self._message_store.replace_user_turn_from_message(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    target_message_id=parent_message_id,
                    message_id=reserved_message_id,
                    content=raw_prompt,
                    ui_meta={
                        "created_at": started_at,
                        **zone_meta,
                        "edited_from": parent_message_id,
                        **submission_meta,
                        **({"scratch_refs": trusted_scratch_refs} if trusted_scratch_refs else {}),
                    },
                    created_at=started_at,
                )
            except (KeyError, ValueError) as exc:
                raise ValueError(
                    "Edit target is not a user turn — can only edit a user message."
                ) from exc
            user_message_id = reserved_message_id
            effective_prompt = raw_prompt
        elif mode == "continue":
            # The user resumes the last turn, which ended early: it goes on
            # with a hidden prompt, and the record it ends with replaces the
            # one it continues (history_codec.load_for_ui). A client that
            # names the turn (a turn stopped live has no id there yet) must
            # name the last one.
            resumed = continuable_turn(
                await self._message_store.read_active_segment_lines(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                )
            )
            if resumed is None or parent_message_id not in (None, resumed.message_id):
                raise ValueError("This turn can no longer be resumed.")
            effective_prompt = turn_resumed_note()
            user_message_id = await self._message_store.append_user_turn(
                workspace_id=workspace_id,
                chat_id=chat_id,
                content=effective_prompt,
                ui_meta={
                    "created_at": started_at,
                    **zone_meta,
                    "continues": resumed.message_id,
                    **submission_meta,
                },
                created_at=started_at,
                message_id=reserved_message_id,
            )
        else:
            if not clean_prompt and not images and not trusted_scratch_refs:
                raise ValueError("Prompt cannot be empty.")
            user_message_id = await self._message_store.append_user_turn(
                workspace_id=workspace_id,
                chat_id=chat_id,
                content=raw_prompt,
                ui_meta={
                    "created_at": started_at,
                    **zone_meta,
                    **({"queue_id": queue_id} if queue_id else {}),
                    # The task this prompt starts a run of: the model's note
                    # on it is derived from this, like the time's from ``tz``.
                    **({"scheduled_task": scheduled_task} if scheduled_task else {}),
                    **({"runtime_event": runtime_event} if runtime_event else {}),
                    **submission_meta,
                    **({"scratch_refs": trusted_scratch_refs} if trusted_scratch_refs else {}),
                },
                images=images or [],
                created_at=started_at,
                message_id=reserved_message_id,
            )
            effective_prompt = raw_prompt

        # The prompt itself goes out live; earlier unanswered input stays in
        # the history, followed by the notes that go before the prompt.
        message_history = await self._message_store.read_agent_history(
            workspace_id=workspace_id,
            chat_id=chat_id,
            current=current,
            prompt_id=user_message_id,
        )
        return PreparedTurn(
            workspace_id=workspace_id,
            chat_id=chat_id,
            mode=mode,
            user_message_id=user_message_id,
            started_at=started_at,
            effective_prompt=effective_prompt,
            message_history=message_history,
            pre_turn_count=len(message_history) + 1,
            user_content_parts=trusted_scratch_refs,
            runtime_event=runtime_event,
        )

    async def continuation_of(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        user_message_id: str,
    ) -> ContinuableTurn | None:
        """The turn that ``user_message_id`` resumes, when it is a resume's
        hidden prompt (``mode="continue"``), as it stood before that prompt."""
        lines = await self._message_store.read_active_segment_lines(
            workspace_id=workspace_id,
            chat_id=chat_id,
        )
        for index, line in enumerate(lines):
            if line.get("kind") == "model_message" and line.get("id") == user_message_id:
                return continuable_turn(lines[:index]) if continues(line) else None
        return None

    async def persist_completed_turn(
        self,
        turn: TurnPersistenceInput,
    ) -> PersistedTurn:
        if self._state_getter() in (
            ChatLifecycleState.STREAMING,
            ChatLifecycleState.WAITING_FOR_APPROVAL,
        ):
            await self._lifecycle.turn_completed()
        try:
            persisted = await self._write_completed_turn(turn)
        except Exception:
            await self._lifecycle.persist_failed()
            raise
        await self._lifecycle.persist_succeeded()
        return persisted

    async def persist_failed_turn(
        self,
        turn: TurnPersistenceInput,
    ) -> PersistedTurn:
        if self._state_getter() in (
            ChatLifecycleState.STREAMING,
            ChatLifecycleState.WAITING_FOR_APPROVAL,
        ):
            await self._lifecycle.turn_failed()
        try:
            persisted = await self._write_error_turn(turn)
        except Exception:
            await self._lifecycle.persist_failed()
            raise
        await self._lifecycle.persist_succeeded()
        return persisted

    async def persist_stopped_turn(
        self,
        turn: TurnPersistenceInput,
    ) -> PersistedTurn:
        state = self._state_getter()
        if state in (
            ChatLifecycleState.STREAMING,
            ChatLifecycleState.WAITING_FOR_APPROVAL,
        ):
            await self._lifecycle.stop_requested()
        if self._state_getter() == ChatLifecycleState.STOPPED:
            await self._lifecycle.stop_ready_to_persist()
        # A stop keeps who stopped it (``interrupted``: the app did, say as it
        # shut down); anything else is saved as the user's stop.
        finish_reason = (
            turn.finish_reason if turn.finish_reason in STOPPED_FINISH_REASONS else "user_stopped"
        )
        stopped = turn.model_copy(update={"finish_reason": finish_reason})
        try:
            persisted = await self._write_error_turn(stopped)
        except Exception:
            await self._lifecycle.persist_failed()
            raise
        await self._lifecycle.persist_succeeded()
        return persisted

    async def _write_completed_turn(
        self,
        turn: TurnPersistenceInput,
    ) -> PersistedTurn:
        ui_meta = {
            "service_name": turn.service_name or turn.harness_mode,
            "model_name": turn.model_name or turn.llm_id,
            "finish_reason": turn.finish_reason,
            "usage": turn.usage or turn.persisted_usage,
            "content_parts": turn.content_parts,
            "content": turn.final_content,
            "request_params": {
                "llm_id": turn.llm_id,
                **({"harness_mode": turn.harness_mode} if turn.harness_mode else {}),
            },
            "message_metadata": turn.message_metadata,
        }
        if turn.paused_ms:
            ui_meta["paused_ms"] = turn.paused_ms
        model_message_ids = await self._append_model_messages(turn)
        committed_message_id = model_message_ids[-1] if model_message_ids else None
        completed_at = await self._message_store.append_turn_meta(
            workspace_id=turn.workspace_id,
            chat_id=turn.chat_id,
            mode=turn.mode,
            llm_id=turn.llm_id,
            harness_mode=turn.harness_mode,
            usage=turn.usage,
            committed_msg_id=committed_message_id,
            ui_meta=ui_meta,
            shell_session=turn.shell_session,
            shell_session_started=turn.shell_session_started,
        )
        try:
            self._meta_store.record_turn(
                workspace_id=turn.workspace_id,
                chat_id=turn.chat_id,
                llm_id=turn.llm_id,
                harness_mode=turn.harness_mode,
                usage=turn.usage,
                finish_reason=turn.finish_reason,
            )
        except Exception:
            logger.warning(
                "Failed to update chat meta.json",
                chat_id=turn.chat_id,
                exc_info=True,
            )
        committed_event = {
            "type": "committed_message",
            "mode": turn.mode,
            "message": _build_committed_message(
                message_id=committed_message_id,
                chat_id=turn.chat_id,
                user_id=turn.user_id,
                role="assistant",
                content=turn.final_content,
                content_parts=turn.content_parts,
                ui_meta=ui_meta,
                created_at=completed_at,
            ),
            # A resumed turn's prompt is hidden: its message replaces the one
            # it continues, with no user message of its own.
            "user_message": None
            if turn.continues
            else _build_committed_message(
                message_id=turn.user_message_id,
                chat_id=turn.chat_id,
                user_id=turn.user_id,
                role="user",
                content=turn.effective_prompt,
                content_parts=turn.user_content_parts or None,
                ui_meta=None,
                created_at=turn.started_at,
            ),
        }
        user_message = committed_event["user_message"]
        if (
            user_message is not None
            and turn.runtime_event is not None
            and turn.runtime_event.get("audience") == "model"
        ):
            user_message.update(
                role="status", content=turn.runtime_event.get("summary") or "Runtime update.",
                content_parts=None,
                metadata={"kind": "runtime_event", "runtime_event": turn.runtime_event},
            )
        return PersistedTurn(
            model_message_ids=model_message_ids,
            committed_message_id=committed_message_id,
            ui_meta=ui_meta,
            final_content=turn.final_content,
            content_parts=turn.content_parts,
            committed_event=committed_event,
        )

    async def _write_error_turn(
        self,
        turn: TurnPersistenceInput,
    ) -> PersistedTurn:
        # Seal any deferred/unresolved tool calls before persisting so the
        # history never ends with an unmatched tool_use (a stop or crash while
        # WAITING_FOR_APPROVAL would otherwise 400 the next turn). The result
        # says how each call ended. Why the turn ended reaches the model as a
        # note before the next prompt (history_codec.load_for_agent).
        sealed = turn.model_copy(
            update={
                "model_messages": seal_dangling_tool_calls(
                    turn.model_messages, turn.unfinished_tool_calls
                )
            }
        )
        model_message_ids = await self._append_model_messages(sealed)
        # The committed id is the assistant message, never a synthetic seal.
        committed_message_id = next(
            (
                msg_id
                for msg, msg_id in zip(
                    reversed(sealed.model_messages), reversed(model_message_ids), strict=False
                )
                if isinstance(msg, ModelResponse)
            ),
            model_message_ids[-1] if model_message_ids else None,
        )
        sanitized_error = _sanitize_error_for_history(turn.error_msg)
        final_content = turn.final_content
        content_parts = list(turn.content_parts)
        ui_content = final_content or sanitized_error or ""
        if not content_parts and ui_content:
            content_parts = [{"type": "text", "text": ui_content}]
        ui_meta: dict[str, Any] = {
            "service_name": turn.service_name or turn.harness_mode,
            "model_name": turn.model_name or turn.llm_id,
            "finish_reason": turn.finish_reason,
            "usage": turn.usage or turn.persisted_usage,
            "content_parts": content_parts,
            "content": ui_content,
        }
        if sanitized_error:
            ui_meta["error"] = sanitized_error
        if turn.paused_ms:
            ui_meta["paused_ms"] = turn.paused_ms
        await self._message_store.append_turn_meta(
            workspace_id=turn.workspace_id,
            chat_id=turn.chat_id,
            mode=turn.mode,
            llm_id=turn.llm_id,
            harness_mode=turn.harness_mode,
            usage=turn.usage,
            committed_msg_id=committed_message_id,
            ui_meta=ui_meta,
            shell_session=turn.shell_session,
            shell_session_started=turn.shell_session_started,
        )
        return PersistedTurn(
            model_message_ids=model_message_ids,
            committed_message_id=committed_message_id,
            ui_meta=ui_meta,
            final_content=ui_content,
            content_parts=content_parts,
        )

    async def _append_model_messages(
        self,
        turn: TurnPersistenceInput,
    ) -> list[str]:
        if not turn.model_messages:
            return []
        return await self._message_store.append_model_messages(
            workspace_id=turn.workspace_id,
            chat_id=turn.chat_id,
            messages=turn.model_messages,
        )


def _build_committed_message(
    *,
    message_id: str | None,
    chat_id: str,
    user_id: str,
    role: str,
    content: str,
    content_parts: list[dict[str, Any]] | None,
    ui_meta: dict[str, Any] | None,
    created_at: str | None = None,
) -> dict[str, Any] | None:
    """Wire-format ChatMessage shape the desktop renderer still consumes."""
    if message_id is None:
        return None
    now = created_at or _utcnow_iso()
    ui = ui_meta or {}
    return {
        "message_id": message_id,
        "chat_id": chat_id,
        "user_id": user_id,
        "role": role,
        "content": content,
        "content_parts": content_parts,
        "metadata": ui.get("message_metadata") or {},
        "service_name": ui.get("service_name"),
        "model_name": ui.get("model_name"),
        "finish_reason": ui.get("finish_reason"),
        "error": ui.get("error"),
        "paused_ms": ui.get("paused_ms"),
        "usage": ui.get("usage"),
        "request_params": ui.get("request_params"),
        "created_at": now,
        "updated_at": now,
    }
