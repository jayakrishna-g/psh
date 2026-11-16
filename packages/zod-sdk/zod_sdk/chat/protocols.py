"""Storage protocol for shared chat service logic."""

from __future__ import annotations

from typing import Any, Protocol

from .models import Chat, ChatMessage, MessageFeedback


class ChatStoreProtocol(Protocol):
    """Storage contract shared by Mongo and SQLite chat stores."""

    async def create_chat(
        self,
        *,
        user_id: str,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        chat_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> Chat: ...

    async def get_chat(
        self,
        chat_id: str,
        user_id: str | None,
        *,
        allow_create: bool = False,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> Chat: ...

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
    ) -> Chat: ...

    async def find_chat_by_external(
        self,
        user_id: str,
        external_chat_id: str,
        platform: str,
    ) -> Chat | None: ...

    async def list_chats(
        self,
        user_id: str,
        *,
        limit: int = 20,
        offset: int = 0,
    ) -> list[Chat]: ...

    async def list_pinned_chats(self, user_id: str) -> list[Chat]: ...

    async def search_chats(
        self,
        user_id: str,
        query: str,
        *,
        limit: int = 20,
    ) -> list[Chat]: ...

    async def set_active_leaf(
        self,
        chat_id: str,
        user_id: str,
        message_id: str | None,
        *,
        selected_at: str | None = None,
    ) -> Chat: ...

    async def get_chat_message(
        self,
        chat_id: str,
        user_id: str,
        message_id: str,
    ) -> ChatMessage | None: ...

    async def get_message_unchecked(self, message_id: str) -> ChatMessage | None: ...

    async def get_latest_child(
        self,
        chat_id: str,
        parent_message_id: str,
    ) -> ChatMessage | None: ...

    async def list_variants(
        self,
        chat_id: str,
        user_id: str,
        message_id: str,
    ) -> list[ChatMessage]: ...

    async def get_ui_history(
        self,
        chat_id: str,
        user_id: str,
        limit: int | None = None,
        *,
        before_message_id: str | None = None,
    ) -> list[ChatMessage]: ...

    async def get_agent_history(
        self,
        chat_id: str,
        user_id: str,
        *,
        leaf_message_id: str | None = None,
    ) -> list[ChatMessage]: ...

    async def append_message(
        self,
        *,
        chat_id: str,
        user_id: str,
        role: str,
        content: str,
        metadata: dict[str, Any] | None = None,
        parent_message_id: str | None = None,
        content_parts: list[dict[str, Any]] | None = None,
        service_name: str | None = None,
        model_name: str | None = None,
        finish_reason: str | None = None,
        usage: dict[str, Any] | None = None,
        request_params: dict[str, Any] | None = None,
        message_id: str | None = None,
        _chat: Chat | None = None,
    ) -> ChatMessage: ...

    async def upsert_message_feedback(
        self,
        feedback: MessageFeedback,
    ) -> MessageFeedback: ...

    async def list_message_feedback(
        self,
        chat_id: str,
        user_id: str,
        message_ids: list[str] | None = None,
    ) -> list[MessageFeedback]: ...
