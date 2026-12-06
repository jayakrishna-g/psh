"""Storage-agnostic chat service logic."""

from __future__ import annotations

import uuid
from typing import Any, Protocol

import structlog

logger = structlog.get_logger(__name__)

from cairnly_sdk.core.composer import ComposerPreferences  # noqa: E402

from .feedback_processing import (  # noqa: E402
    detect_feedback_language,
    normalize_feedback_comment,
    sanitize_feedback_comment,
    translation_status_for_language,
)
from .models import (  # noqa: E402
    Chat,
    ChatMessage,
    MessageFeedback,
    normalize_chat_metadata,
    normalize_feedback_rating,
    normalize_feedback_reason,
    normalize_feedback_reasons,
)
from .protocols import ChatStoreProtocol  # noqa: E402

_UNSET: Any = object()


def _first_string(values: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = values.get(key)
        if isinstance(value, str) and value:
            return value
    return None


class ChatDomainError(RuntimeError):
    """Shared domain error raised by chat service operations."""


class FeedbackScoreWriterProtocol(Protocol):
    async def write_message_feedback_score(
        self,
        feedback: MessageFeedback,
        message: ChatMessage,
    ) -> None: ...


class ChatService:
    """Business logic shared by gateway and local runtime chat backends."""

    def __init__(
        self,
        store: ChatStoreProtocol,
        *,
        history_limit: int = 50,
        feedback_score_writer: FeedbackScoreWriterProtocol | None = None,
    ) -> None:
        self.store = store
        self.history_limit = history_limit
        self.feedback_score_writer = feedback_score_writer

    async def create_chat(
        self,
        user_id: str,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        *,
        extra: dict[str, Any] | None = None,
    ) -> Chat:
        return await self.store.create_chat(user_id=user_id, title=title, metadata=metadata, extra=extra)

    async def get_chat(self, chat_id: str, user_id: str) -> Chat:
        try:
            return await self.store.get_chat(chat_id, user_id, allow_create=False)
        except Exception as exc:
            raise ChatDomainError(f"Chat {chat_id} not found") from exc

    async def update_chat(
        self,
        chat_id: str,
        user_id: str,
        *,
        title: str | None = None,
        is_pinned: bool | None = None,
        composer_preferences: ComposerPreferences | None = None,
        extra_updates: dict[str, Any] | None = None,
        metadata_updates: dict[str, Any] | None = None,
    ) -> Chat:
        if (
            title is None
            and is_pinned is None
            and composer_preferences is None
            and extra_updates is None
            and metadata_updates is None
        ):
            return await self.get_chat(chat_id, user_id)

        metadata = dict(metadata_updates or {})
        if composer_preferences is not None:
            metadata["composer_preferences"] = composer_preferences.model_dump(mode="python")

        return await self.store.update_chat(
            chat_id,
            user_id,
            title=title,
            is_pinned=is_pinned,
            metadata_updates=metadata or None,
            extra_updates=extra_updates,
        )

    async def list_chats(
        self,
        user_id: str,
        limit: int = 20,
        offset: int = 0,
    ) -> list[Chat]:
        return await self.store.list_chats(user_id, limit=limit, offset=offset)

    async def list_pinned_chats(self, user_id: str) -> list[Chat]:
        return await self.store.list_pinned_chats(user_id)

    async def search_chats(
        self,
        user_id: str,
        query: str,
        *,
        limit: int = 20,
    ) -> list[Chat]:
        return await self.store.search_chats(user_id, query, limit=limit)

    async def archive_chat(self, chat_id: str, user_id: str) -> Chat:
        return await self.store.update_chat(chat_id, user_id, status="archived")

    async def create_message(
        self,
        chat_id: str,
        user_id: str,
        *,
        role: str,
        content: str,
        metadata: dict[str, Any] | None = None,
        parent_message_id: str | None = _UNSET,
        content_parts: list[dict[str, Any]] | None = None,
        service_name: str | None = None,
        model_name: str | None = None,
        finish_reason: str | None = None,
        usage: dict[str, Any] | None = None,
        request_params: dict[str, Any] | None = None,
        message_id: str | None = None,
        _chat: Chat | None = None,
    ) -> ChatMessage:
        extra: dict[str, Any] = {}
        if parent_message_id is not _UNSET:
            extra["parent_message_id"] = parent_message_id

        return await self.store.append_message(
            chat_id=chat_id,
            user_id=user_id,
            role=role,
            content=content,
            metadata=metadata,
            content_parts=content_parts,
            service_name=service_name,
            model_name=model_name,
            finish_reason=finish_reason,
            usage=usage,
            request_params=request_params,
            message_id=message_id,
            _chat=_chat,
            **extra,
        )

    async def get_message(
        self,
        chat_id: str,
        user_id: str,
        message_id: str,
    ) -> ChatMessage:
        message = await self.store.get_chat_message(chat_id, user_id, message_id)
        if not message:
            raise ChatDomainError(f"Message {message_id} not found in chat {chat_id}")
        return message

    async def submit_message_feedback(
        self,
        chat_id: str,
        user_id: str,
        message_id: str,
        *,
        rating: str,
        reason: str | None = None,
        reasons: list[str] | None = None,
        original_feedback: str | None = None,
        surface: str | None = None,
        feedback_source: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> MessageFeedback:
        normalized_rating = normalize_feedback_rating(rating)
        normalized_reason = normalize_feedback_reason(reason, normalized_rating)
        normalized_reasons = normalize_feedback_reasons(reasons, normalized_rating)
        normalized_comment = normalize_feedback_comment(original_feedback)
        feedback_language = detect_feedback_language(normalized_comment)
        translation_status = translation_status_for_language(feedback_language)
        sanitization = sanitize_feedback_comment(normalized_comment)
        message = await self.get_message(chat_id, user_id, message_id)
        if message.role != "assistant":
            raise ChatDomainError("Feedback is only supported for assistant messages")

        message_metadata = message.metadata if isinstance(message.metadata, dict) else {}
        trace_id = _first_string(
            message_metadata,
            "langfuse_trace_id",
            "llm_trace_id",
            "trace_id",
            "request_id",
        )
        litellm_trace_id = _first_string(
            message_metadata,
            "litellm_trace_id",
            "llm_trace_id",
            "request_id",
            "trace_id",
        )
        generation_id = _first_string(
            message_metadata,
            "langfuse_generation_id",
            "generation_id",
            "observation_id",
        )
        safe_metadata = {
            key: value
            for key, value in (metadata or {}).items()
            if key
            in {
                "parent_message_id",
                "message_role",
                "variant_count",
                "variant_position",
                "content_length",
                "content_part_types",
                "content_type",
            }
            and value is not None
        }
        if message.parent_message_id:
            safe_metadata.setdefault("parent_message_id", message.parent_message_id)
        safe_metadata["message_role"] = message.role

        now_feedback = MessageFeedback(
            feedback_id=f"feedback_{uuid.uuid4().hex[:12]}",
            chat_id=chat_id,
            message_id=message_id,
            user_id=user_id,
            rating=normalized_rating,
            reason=normalized_reason,
            reasons=normalized_reasons,
            original_feedback=normalized_comment,
            sanitized_feedback=sanitization.sanitized_text,
            feedback_language=feedback_language,
            translation_status=translation_status,
            pii_redaction_status=sanitization.status,
            pii_entities=sanitization.entities,
            surface=surface,
            feedback_source=feedback_source,
            langfuse_trace_id=trace_id,
            litellm_trace_id=litellm_trace_id,
            langfuse_generation_id=generation_id,
            model_name=message.model_name,
            service_name=message.service_name,
            metadata=safe_metadata,
        )
        logger.info(
            "Feedback MongoDB upsert starting",
            feedback_id=now_feedback.feedback_id,
            chat_id=chat_id,
            message_id=message_id,
            rating=now_feedback.rating,
            langfuse_trace_id=now_feedback.langfuse_trace_id,
            model_name=now_feedback.model_name,
        )
        try:
            feedback = await self.store.upsert_message_feedback(now_feedback)
        except Exception:
            logger.error(
                "Feedback MongoDB upsert failed",
                feedback_id=now_feedback.feedback_id,
                chat_id=chat_id,
                message_id=message_id,
                exc_info=True,
            )
            raise
        logger.info(
            "Feedback MongoDB upsert succeeded",
            feedback_id=feedback.feedback_id,
            langfuse_trace_id=feedback.langfuse_trace_id,
            has_score_writer=self.feedback_score_writer is not None,
            will_write_langfuse=bool(self.feedback_score_writer and feedback.langfuse_trace_id),
        )

        if self.feedback_score_writer is not None and feedback.langfuse_trace_id:
            await self.feedback_score_writer.write_message_feedback_score(feedback, message)

        return feedback

    async def list_message_feedback(
        self,
        chat_id: str,
        user_id: str,
        message_ids: list[str] | None = None,
    ) -> list[MessageFeedback]:
        await self.get_chat(chat_id, user_id)
        return await self.store.list_message_feedback(chat_id, user_id, message_ids)

    async def get_ui_history(
        self,
        chat_id: str,
        user_id: str,
        limit: int | None = None,
        *,
        before_message_id: str | None = None,
    ) -> list[ChatMessage]:
        return await self.store.get_ui_history(
            chat_id,
            user_id,
            limit=limit,
            before_message_id=before_message_id,
        )

    async def get_agent_history(
        self,
        chat_id: str,
        user_id: str,
        *,
        leaf_message_id: str | None = None,
    ) -> list[ChatMessage]:
        return await self.store.get_agent_history(
            chat_id,
            user_id,
            leaf_message_id=leaf_message_id,
        )

    async def get_active_path(
        self,
        chat_id: str,
        user_id: str,
    ) -> list[ChatMessage]:
        return await self.store.get_ui_history(chat_id, user_id, limit=None)

    async def list_variants(
        self,
        chat_id: str,
        message_id: str,
        user_id: str,
    ) -> list[ChatMessage]:
        return await self.store.list_variants(chat_id, user_id, message_id)

    async def select_variant(
        self,
        chat_id: str,
        message_id: str,
        user_id: str,
    ) -> list[ChatMessage]:
        current = await self.get_message(chat_id, user_id, message_id)
        visited = {current.message_id}

        while True:
            child = await self.store.get_latest_child(chat_id, current.message_id)
            if not child or child.message_id in visited:
                break
            visited.add(child.message_id)
            current = child

        await self.store.set_active_leaf(chat_id, user_id, current.message_id)
        return await self.get_active_path(chat_id, user_id)

    async def ensure_chat(
        self,
        chat_id: str | None,
        user_id: str,
        *,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        extra: dict[str, Any] | None = None,
        system_message: str | None = None,
    ) -> Chat:
        if chat_id:
            try:
                return await self.get_chat(chat_id, user_id)
            except ChatDomainError:
                pass

        safe_meta = {key: value for key, value in (metadata or {}).items() if value is not None}
        external_chat_id = safe_meta.get("external_chat_id")
        platform = safe_meta.get("platform")

        if external_chat_id and platform:
            existing = await self.store.find_chat_by_external(user_id, external_chat_id, platform)
            if existing:
                if safe_meta or extra:
                    merged_meta = normalize_chat_metadata(existing.chat_id, {**existing.metadata, **safe_meta})
                    if merged_meta != existing.metadata or extra:
                        existing = await self.store.update_chat(
                            existing.chat_id,
                            user_id,
                            metadata_updates=merged_meta,
                            replace_metadata=True,
                            extra_updates={**existing.extra, **(extra or {})},
                            replace_extra=bool(extra),
                        )
                return existing

        chat = await self.create_chat(user_id, title=title, metadata=safe_meta, extra=extra)

        if system_message:
            await self.create_message(
                chat.chat_id,
                user_id,
                role="system",
                content=system_message,
                metadata={"auto": True},
            )

        return chat

    async def ingest_user_message(
        self,
        user_id: str,
        *,
        chat_id: str | None,
        external_chat_id: str | None,
        platform: str | None,
        title: str | None,
        metadata: dict[str, Any] | None,
        role: str,
        content: str,
        message_metadata: dict[str, Any] | None = None,
        history_limit: int,
        extra: dict[str, Any] | None = None,
    ) -> tuple[Chat, list[ChatMessage], ChatMessage]:
        ensure_meta = dict(metadata or {})
        if external_chat_id and platform:
            ensure_meta.setdefault("external_chat_id", external_chat_id)
            ensure_meta.setdefault("platform", platform)
        elif platform:
            ensure_meta.setdefault("platform", platform)

        safe = {key: value for key, value in ensure_meta.items() if value is not None} or None
        chat = await self.ensure_chat(
            chat_id,
            user_id,
            title=title,
            metadata=safe,
            extra=extra,
        )

        user_message = await self.create_message(
            chat.chat_id,
            user_id,
            role=role,
            content=content,
            metadata=message_metadata,
        )
        history = await self.get_ui_history(chat.chat_id, user_id, limit=history_limit)
        return chat, history, user_message

    async def fork_chat(
        self,
        source_chat_id: str,
        user_id: str,
        fork_at_message_id: str,
    ) -> tuple[Chat, int]:
        source_chat = await self.get_chat(source_chat_id, user_id)
        await self.get_message(source_chat_id, user_id, fork_at_message_id)

        source_msgs = await self.store.get_agent_history(
            source_chat_id,
            user_id,
            leaf_message_id=fork_at_message_id,
        )
        source_msgs = [message for message in source_msgs if message.chat_id == source_chat_id]

        original_title = source_chat.title or "Untitled"
        fork_meta = normalize_chat_metadata(
            f"fork_{uuid.uuid4().hex[:8]}",
            {
                key: value
                for key, value in (source_chat.metadata or {}).items()
                if key != "active_leaf_message_id"
            },
        )
        fork_meta["forked_from"] = {
            "chat_id": source_chat_id,
            "message_id": fork_at_message_id,
        }
        new_chat = await self.create_chat(
            user_id,
            title=f"Fork of {original_title}",
            metadata=fork_meta,
            extra=dict(source_chat.extra or {}),
        )

        if not source_msgs:
            return new_chat, 0

        remapped: dict[str, str] = {}
        copied = 0
        latest_id: str | None = None

        for message in source_msgs:
            new_parent = remapped.get(message.parent_message_id) if message.parent_message_id else None
            safe_meta = {
                key: value
                for key, value in (message.metadata or {}).items()
                if key not in {"branch_ids", "branch_count", "latest_branch_id"}
            }
            created = await self.create_message(
                chat_id=new_chat.chat_id,
                user_id=user_id,
                role=message.role,
                content=message.content,
                content_parts=message.content_parts or [],
                metadata=safe_meta,
                service_name=message.service_name,
                model_name=message.model_name,
                parent_message_id=new_parent,
                finish_reason=message.finish_reason,
                usage=message.usage,
                request_params=message.request_params,
            )
            remapped[message.message_id] = created.message_id
            latest_id = created.message_id
            copied += 1

        if latest_id:
            new_chat = await self.store.set_active_leaf(new_chat.chat_id, user_id, latest_id)
        return new_chat, copied
