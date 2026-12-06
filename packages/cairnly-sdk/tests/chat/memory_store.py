"""In-memory ChatStoreProtocol implementation for testing.

Provides the same semantics as MongoChatStore / SqliteChatStore without
any database dependency.  Use it to test ChatService, branching, variants,
and history logic in pure-Python tests.

Usage::

    store = MemoryChatStore()
    service = ChatService(store)
    chat = await service.create_chat("user-1", title="Test")
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from cairnly_sdk.chat.models import Chat, ChatMessage, MessageFeedback, normalize_chat_metadata

_UNSET_PARENT: Any = object()


class ChatNotFoundError(Exception):
    pass


class ChatDomainError(Exception):
    pass


class MemoryChatStore:
    """In-memory store implementing ChatStoreProtocol for tests."""

    def __init__(self) -> None:
        self.chats: dict[str, Chat] = {}
        self.messages: dict[str, ChatMessage] = {}
        self.feedbacks: dict[tuple[str, str, str], MessageFeedback] = {}

    # ------------------------------------------------------------------
    # Chat CRUD
    # ------------------------------------------------------------------

    async def create_chat(
        self,
        *,
        user_id: str,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        chat_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> Chat:
        resolved_id = chat_id or f"chat_{uuid.uuid4().hex[:12]}"
        normalized = normalize_chat_metadata(resolved_id, metadata)
        now = datetime.now(UTC)
        chat = Chat(
            chat_id=resolved_id,
            user_id=user_id,
            title=title,
            metadata=normalized,
            extra=extra or {},
            created_at=now,
            updated_at=now,
        )
        self.chats[resolved_id] = chat
        return chat

    async def get_chat(
        self,
        chat_id: str,
        user_id: str | None,
        *,
        allow_create: bool = False,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> Chat:
        chat = self.chats.get(chat_id)
        if chat and (user_id is None or chat.user_id == user_id):
            return chat
        if allow_create and user_id:
            return await self.create_chat(
                user_id=user_id, title=title, metadata=metadata, chat_id=chat_id, extra=extra,
            )
        raise ChatDomainError(f"Chat {chat_id} not found")

    async def update_chat(
        self,
        chat_id: str,
        user_id: str,
        *,
        title: str | None = None,
        is_pinned: bool | None = None,
        status: str | None = None,
        metadata_updates: dict[str, Any] | None = None,
        replace_metadata: bool = False,
        extra_updates: dict[str, Any] | None = None,
        replace_extra: bool = False,
    ) -> Chat:
        current = await self.get_chat(chat_id, user_id)
        metadata = (
            normalize_chat_metadata(chat_id, metadata_updates)
            if replace_metadata
            else normalize_chat_metadata(chat_id, {**current.metadata, **(metadata_updates or {})})
        )
        updated = current.model_copy(
            update={
                "title": title if title is not None else current.title,
                "is_pinned": is_pinned if is_pinned is not None else current.is_pinned,
                "status": status if status is not None else current.status,
                "metadata": metadata,
                "extra": {**(current.extra or {}), **{k: v for k, v in (extra_updates or {}).items() if v is not None}} if not replace_extra else (extra_updates or {}),
                "updated_at": datetime.now(UTC),
            },
            deep=True,
        )
        self.chats[chat_id] = updated
        return updated

    async def find_chat_by_external(
        self, user_id: str, external_chat_id: str, platform: str,
    ) -> Chat | None:
        for chat in self.chats.values():
            if (
                chat.user_id == user_id
                and chat.metadata.get("external_chat_id") == external_chat_id
                and chat.metadata.get("platform") == platform
            ):
                return chat
        return None

    async def list_chats(self, user_id: str, *, limit: int = 20, offset: int = 0) -> list[Chat]:
        result = [c for c in self.chats.values() if c.user_id == user_id and c.status != "archived"]
        result.sort(key=lambda c: c.updated_at, reverse=True)
        return result[offset : offset + limit]

    async def list_pinned_chats(self, user_id: str) -> list[Chat]:
        return [c for c in self.chats.values() if c.user_id == user_id and c.is_pinned and c.status != "archived"]

    async def search_chats(self, user_id: str, query: str, *, limit: int = 20) -> list[Chat]:
        q = query.lower()
        return [c for c in self.chats.values() if c.user_id == user_id and c.title and q in c.title.lower()][:limit]

    # ------------------------------------------------------------------
    # Active leaf
    # ------------------------------------------------------------------

    async def set_active_leaf(
        self,
        chat_id: str,
        user_id: str,
        message_id: str | None,
        *,
        selected_at: str | None = None,
    ) -> Chat:
        return await self.update_chat(
            chat_id, user_id,
            metadata_updates={
                "active_leaf_message_id": message_id,
                "active_leaf_selected_at": selected_at or datetime.now(UTC).isoformat(),
            },
        )

    # ------------------------------------------------------------------
    # Message reads
    # ------------------------------------------------------------------

    async def get_chat_message(
        self, chat_id: str, user_id: str, message_id: str,
    ) -> ChatMessage | None:
        msg = self.messages.get(message_id)
        if not msg or msg.chat_id != chat_id:
            return None
        annotated = await self._annotate_variants([msg])
        return annotated[0]

    async def get_message_unchecked(self, message_id: str) -> ChatMessage | None:
        return self.messages.get(message_id)

    async def get_latest_child(self, chat_id: str, parent_message_id: str) -> ChatMessage | None:
        children = [
            m for m in self.messages.values()
            if m.chat_id == chat_id and m.parent_message_id == parent_message_id
        ]
        if not children:
            return None
        children.sort(key=lambda m: m.created_at, reverse=True)
        return children[0]

    # ------------------------------------------------------------------
    # Variants
    # ------------------------------------------------------------------

    async def list_variants(
        self, chat_id: str, user_id: str, message_id: str,
    ) -> list[ChatMessage]:
        msg = self.messages.get(message_id)
        if not msg or msg.chat_id != chat_id:
            raise ChatDomainError(f"Message {message_id} not found")
        siblings = [
            m for m in self.messages.values()
            if m.chat_id == chat_id and m.parent_message_id == msg.parent_message_id and m.role == msg.role
        ]
        siblings.sort(key=lambda m: m.created_at)
        return await self._annotate_variants(siblings or [msg])

    # ------------------------------------------------------------------
    # History
    # ------------------------------------------------------------------

    async def get_ui_history(
        self,
        chat_id: str,
        user_id: str,
        limit: int | None = None,
        *,
        before_message_id: str | None = None,
    ) -> list[ChatMessage]:
        chat = await self.get_chat(chat_id, user_id)
        active_leaf = chat.metadata.get("active_leaf_message_id")
        if not isinstance(active_leaf, str) or not active_leaf:
            # Legacy: return all messages sorted by sequence
            msgs = [m for m in self.messages.values() if m.chat_id == chat_id]
            msgs.sort(key=lambda m: (m.sequence or 0, m.created_at))
            return await self._annotate_variants(msgs[-(limit or 50):])

        # Walk parent chain from leaf to root
        path = self._walk_to_root(active_leaf)
        path.reverse()  # root → leaf order
        if limit and len(path) > limit:
            path = path[-limit:]
        return await self._annotate_variants(path)

    async def get_agent_history(
        self,
        chat_id: str,
        user_id: str,
        *,
        leaf_message_id: str | None = None,
    ) -> list[ChatMessage]:
        chat = await self.get_chat(chat_id, user_id)
        active_leaf = leaf_message_id or chat.metadata.get("active_leaf_message_id")
        if not isinstance(active_leaf, str) or not active_leaf:
            msgs = [m for m in self.messages.values() if m.chat_id == chat_id]
            msgs.sort(key=lambda m: (m.sequence or 0, m.created_at))
            return await self._annotate_variants(msgs)
        path = self._walk_to_root(active_leaf)
        path.reverse()
        return await self._annotate_variants(path)

    # ------------------------------------------------------------------
    # Message writes
    # ------------------------------------------------------------------

    async def append_message(
        self,
        *,
        chat_id: str,
        user_id: str,
        role: str,
        content: str,
        metadata: dict[str, Any] | None = None,
        parent_message_id: str | None = _UNSET_PARENT,
        content_parts: list[dict[str, Any]] | None = None,
        service_name: str | None = None,
        model_name: str | None = None,
        finish_reason: str | None = None,
        usage: dict[str, Any] | None = None,
        request_params: dict[str, Any] | None = None,
        message_id: str | None = None,
        _chat: Chat | None = None,
    ) -> ChatMessage:
        chat = _chat or await self.get_chat(chat_id, user_id, allow_create=True)

        # Resolve parent
        if parent_message_id is _UNSET_PARENT:
            active_leaf = chat.metadata.get("active_leaf_message_id")
            resolved_parent = active_leaf if isinstance(active_leaf, str) and active_leaf else None
        else:
            resolved_parent = parent_message_id

        parent_msg = self.messages.get(resolved_parent) if resolved_parent else None
        sequence = (parent_msg.sequence or 0) + 1 if parent_msg else 1
        now = datetime.now(UTC)

        message = ChatMessage(
            message_id=message_id or f"msg_{uuid.uuid4().hex[:12]}",
            chat_id=chat_id,
            user_id=user_id,
            role=role,
            content=content,
            metadata=metadata or {},
            sequence=sequence,
            parent_message_id=resolved_parent,
            variant_count=1,
            content_parts=list(content_parts or []),
            service_name=service_name,
            model_name=model_name,
            finish_reason=finish_reason,
            usage=usage,
            request_params=request_params,
            created_at=now,
            updated_at=now,
        )
        self.messages[message.message_id] = message

        # Update active leaf
        await self.set_active_leaf(chat_id, user_id, message.message_id)

        return (await self._annotate_variants([message]))[0]

    async def upsert_message_feedback(self, feedback: MessageFeedback) -> MessageFeedback:
        key = (feedback.chat_id, feedback.message_id, feedback.user_id)
        existing = self.feedbacks.get(key)
        if existing is not None:
            feedback = feedback.model_copy(
                update={
                    "feedback_id": existing.feedback_id,
                    "created_at": existing.created_at,
                },
                deep=True,
            )
        self.feedbacks[key] = feedback
        return feedback

    async def list_message_feedback(
        self,
        chat_id: str,
        user_id: str,
        message_ids: list[str] | None = None,
    ) -> list[MessageFeedback]:
        if message_ids == []:
            return []
        allowed = set(message_ids) if message_ids is not None else None
        return [
            feedback
            for (
                feedback_chat_id,
                feedback_message_id,
                feedback_user_id,
            ), feedback in self.feedbacks.items()
            if feedback_chat_id == chat_id
            and feedback_user_id == user_id
            and (allowed is None or feedback_message_id in allowed)
        ]

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _walk_to_root(self, leaf_id: str) -> list[ChatMessage]:
        """Walk parent_message_id chain from leaf to root."""
        path: list[ChatMessage] = []
        visited: set[str] = set()
        current_id: str | None = leaf_id
        while current_id and current_id not in visited:
            visited.add(current_id)
            msg = self.messages.get(current_id)
            if not msg:
                break
            path.append(msg)
            current_id = msg.parent_message_id
        return path

    async def _annotate_variants(self, messages: list[ChatMessage]) -> list[ChatMessage]:
        if not messages:
            return messages
        chat_id = messages[0].chat_id
        annotated: list[ChatMessage] = []
        for msg in messages:
            siblings = [
                m for m in self.messages.values()
                if m.chat_id == chat_id and m.parent_message_id == msg.parent_message_id and m.role == msg.role
            ]
            siblings.sort(key=lambda m: (m.created_at, m.message_id))
            position = next(
                (i for i, s in enumerate(siblings, 1) if s.message_id == msg.message_id), 1,
            )
            annotated.append(msg.model_copy(
                update={"variant_count": len(siblings) or 1, "variant_position": position},
                deep=True,
            ))
        return annotated

    async def upsert_message_feedback(self, feedback: MessageFeedback) -> MessageFeedback:  # noqa: F811
        key = (feedback.chat_id, feedback.message_id, feedback.user_id)
        existing = self.feedbacks.get(key)
        if existing is not None:
            feedback = feedback.model_copy(
                update={
                    "feedback_id": existing.feedback_id,
                    "created_at": existing.created_at,
                },
                deep=True,
            )
        self.feedbacks[key] = feedback
        return feedback

    async def list_message_feedback(  # noqa: F811
        self,
        chat_id: str,
        user_id: str,
        message_ids: list[str] | None = None,
    ) -> list[MessageFeedback]:
        if message_ids == []:
            return []
        allowed = set(message_ids) if message_ids is not None else None
        return [
            feedback
            for (
                feedback_chat_id,
                feedback_message_id,
                feedback_user_id,
            ), feedback in self.feedbacks.items()
            if feedback_chat_id == chat_id
            and feedback_user_id == user_id
            and (allowed is None or feedback_message_id in allowed)
        ]
