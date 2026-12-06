"""SQLAlchemy-backed chat-row store.

Only chat-table CRUD lives here. Message bodies live on disk as JSONL
segments (see :mod:`local_runtime.persistence.chat.message_store`), and the runtime
never writes to ``chat_message`` from the agent path.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import case, func, or_, select, update
from sqlalchemy import delete as sa_delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm.attributes import flag_modified
from cairnly_sdk.chat import Chat, normalize_chat_metadata

from local_runtime.persistence.sql.models import ChatModel, ChatSegmentModel, WorkspaceModel
from local_runtime.persistence.sql.results import affected_rows
from local_runtime.persistence.sql.workspace_store import INTERNAL_WORKSPACE_KEY_PREFIX
from local_runtime.schemas.chat import ChatListSort

# What an untitled chat sorts as by name: the title clients show for it.
_UNTITLED_CHAT_TITLE = "New chat"


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _in_user_workspace() -> Any:
    """A chat of a workspace people work in, not one the runtime keeps for
    itself: the daily brief holds its own chat archived in an internal one."""
    return (
        select(WorkspaceModel.id)
        .where(
            WorkspaceModel.id == ChatModel.workspace_id,
            or_(
                WorkspaceModel.workspace_key.is_(None),
                ~WorkspaceModel.workspace_key.startswith(INTERNAL_WORKSPACE_KEY_PREFIX),
            ),
        )
        .exists()
    )


def _chat_list_order(sort: ChatListSort) -> tuple[Any, ...]:
    """The ORDER BY for a chat list after pinned chats, ending on the id so
    that pages never overlap or skip a row when timestamps or titles tie."""
    if sort == "created":
        return (ChatModel.created_at.desc(), ChatModel.id)
    if sort == "name":
        title = func.coalesce(func.nullif(func.trim(ChatModel.title), ""), _UNTITLED_CHAT_TITLE)
        return (title.collate("NOCASE"), ChatModel.updated_at.desc(), ChatModel.id)
    return (ChatModel.updated_at.desc(), ChatModel.created_at.desc(), ChatModel.id)


def _chat_to_domain(m: ChatModel) -> Chat:
    return Chat(
        chat_id=m.id,
        user_id=m.user_id,
        title=m.title,
        status=m.status or "active",
        is_pinned=bool(m.is_pinned),
        metadata=normalize_chat_metadata(m.id, m.metadata_ if isinstance(m.metadata_, dict) else {}),
        extra=m.extra if isinstance(m.extra, dict) else {},
        created_at=datetime.fromisoformat(m.created_at) if isinstance(m.created_at, str) else _utcnow(),
        updated_at=datetime.fromisoformat(m.updated_at) if isinstance(m.updated_at, str) else _utcnow(),
    )


class SqliteChatStore:
    """SQLAlchemy implementation of chat-row storage."""

    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._sf = session_factory

    async def _get_chat_model(
        self, session: AsyncSession, chat_id: str, user_id: str
    ) -> ChatModel | None:
        result = await session.execute(
            select(ChatModel).where(
                ChatModel.id == chat_id, ChatModel.user_id == user_id
            )
        )
        return result.scalar_one_or_none()

    async def get_chat_by_id(self, chat_id: str) -> Chat:
        """Look up a chat by id without requiring user_id — used by SessionManager."""
        async with self._sf() as session:
            result = await session.execute(
                select(ChatModel).where(ChatModel.id == chat_id)
            )
            m = result.scalar_one_or_none()
        if m is None:
            raise KeyError(chat_id)
        return _chat_to_domain(m)

    async def get_active_chats(self, user_id: str, chat_ids: Sequence[str]) -> list[Chat]:
        """Hydrate a search page in order, dropping deleted, archived or transferred hits."""
        if not chat_ids:
            return []
        async with self._sf() as session:
            rows = (await session.scalars(select(ChatModel).where(
                ChatModel.id.in_(chat_ids), ChatModel.user_id == user_id, ChatModel.status == "active",
            ))).all()
        found = {row.id: _chat_to_domain(row) for row in rows}
        return [found[chat_id] for chat_id in chat_ids if chat_id in found]

    async def get_chat_ownership(self, chat_id: str) -> tuple[str, str]:
        """Return the owner/workspace pair used by scoped sidecar storage."""

        async with self._sf() as session:
            result = await session.execute(
                select(ChatModel.user_id, ChatModel.workspace_id).where(
                    ChatModel.id == chat_id
                )
            )
            row = result.one_or_none()
        if row is None or not row.workspace_id:
            raise KeyError(chat_id)
        return str(row.user_id), str(row.workspace_id)

    async def create_chat(
        self,
        *,
        user_id: str,
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        chat_id: str | None = None,
        extra: dict[str, Any] | None = None,
        workspace_id: str | None = None,
        status: str = "active",
    ) -> Chat:
        resolved_id = chat_id or f"chat_{uuid.uuid4().hex[:12]}"
        now = _utcnow().isoformat()
        normalized = normalize_chat_metadata(resolved_id, metadata)

        async with self._sf() as session:
            chat = ChatModel(
                id=resolved_id,
                user_id=user_id,
                workspace_id=workspace_id,
                title=title,
                status=status,
                is_pinned=0,
                metadata_=normalized,
                extra=extra or {},
                created_at=now,
                updated_at=now,
            )
            session.add(chat)
            await session.commit()
            await session.refresh(chat)
            return _chat_to_domain(chat)

    async def create_chat_with_segments(
        self,
        *,
        user_id: str,
        chat_id: str,
        segment_rows: Sequence[Mapping[str, Any]],
        title: str | None = None,
        metadata: dict[str, Any] | None = None,
        extra: dict[str, Any] | None = None,
        workspace_id: str | None = None,
        is_pinned: bool = False,
        created_at: str | None = None,
    ) -> Chat:
        """Publish a prepared Chat and all of its segment indexes atomically.

        Segment bodies must already exist on disk.  Until this transaction
        commits, neither the Chat nor any of its indexes is visible through
        runtime persistence.  This is intentionally separate from ordinary
        Chat creation, whose empty segment is initialized afterwards.
        ``created_at`` keeps a Chat's original creation time when it arrives
        from another Runtime.
        """

        if not segment_rows:
            raise ValueError("A prepared Chat requires at least one segment")

        normalized_rows: list[dict[str, Any]] = []
        active_count = 0
        for expected_seq, raw in enumerate(segment_rows):
            seq = int(raw["seq"])
            path = str(raw["path"])
            is_active = int(raw["is_active"])
            if seq != expected_seq or path != f"segment-{seq:03d}.jsonl":
                raise ValueError("Prepared Chat segments must be contiguous and canonical")
            if is_active not in (0, 1):
                raise ValueError("Prepared Chat segment active flag is invalid")
            active_count += is_active
            normalized_rows.append(
                {
                    "seq": seq,
                    "path": path,
                    "first_line_kind": str(raw["first_line_kind"]),
                    "context_info": dict(raw.get("context_info") or {}),
                    "is_active": is_active,
                    "created_at": str(raw["created_at"]),
                }
            )
        if active_count != 1 or normalized_rows[-1]["is_active"] != 1:
            raise ValueError("A prepared Chat must have exactly one final active segment")

        now = _utcnow().isoformat()
        normalized = normalize_chat_metadata(chat_id, metadata)
        async with self._sf() as session:
            chat = ChatModel(
                id=chat_id,
                user_id=user_id,
                workspace_id=workspace_id,
                title=title,
                status="active",
                is_pinned=int(is_pinned),
                metadata_=normalized,
                extra=extra or {},
                created_at=created_at or now,
                updated_at=now,
            )
            session.add(chat)
            session.add_all(
                [ChatSegmentModel(chat_id=chat_id, **row) for row in normalized_rows]
            )
            # Materialize the return value before the visibility commit. A
            # post-commit refresh could fail after SQLite had already made the
            # fork visible, causing the caller to retry and create a duplicate.
            domain_chat = _chat_to_domain(chat)
            await session.commit()
            return domain_chat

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
        if user_id:
            async with self._sf() as session:
                m = await self._get_chat_model(session, chat_id, user_id)
            if m is not None:
                return _chat_to_domain(m)
        if allow_create and user_id:
            return await self.create_chat(
                user_id=user_id,
                title=title,
                metadata=metadata,
                chat_id=chat_id,
                extra=extra,
            )
        raise KeyError(chat_id)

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
        async with self._sf() as session:
            m = await self._get_chat_model(session, chat_id, user_id)
            if m is None:
                raise KeyError(chat_id)

            current_meta = m.metadata_ if isinstance(m.metadata_, dict) else {}
            current_extra = m.extra if isinstance(m.extra, dict) else {}

            new_meta = (
                normalize_chat_metadata(chat_id, metadata_updates)
                if replace_metadata
                else normalize_chat_metadata(
                    chat_id, {**current_meta, **(metadata_updates or {})}
                )
            )
            new_extra = (
                dict(extra_updates or {})
                if replace_extra
                else {**current_extra, **(extra_updates or {})}
            )

            m.title = title if title is not None else m.title
            m.is_pinned = int(is_pinned) if is_pinned is not None else m.is_pinned
            m.status = status if status is not None else m.status
            m.metadata_ = new_meta
            m.extra = new_extra
            m.updated_at = _utcnow().isoformat()
            await session.commit()
            await session.refresh(m)
            return _chat_to_domain(m)

    async def replace_title_if(
        self,
        chat_id: str,
        title: str,
        *,
        when: Callable[[str | None, dict[str, Any]], bool],
        metadata_updates: dict[str, Any] | None = None,
    ) -> Chat | None:
        """Set a chat's title only while ``when(title, metadata)`` still holds.

        The check and the write share one session, so a rename that landed
        first wins. ``updated_at`` stays put: a title the runtime fills in is
        not activity. Returns the chat, or None when the condition no longer
        holds or the chat is gone.
        """
        async with self._sf() as session:
            result = await session.execute(select(ChatModel).where(ChatModel.id == chat_id))
            m = result.scalar_one_or_none()
            if m is None:
                return None
            current_meta = m.metadata_ if isinstance(m.metadata_, dict) else {}
            if not when(m.title, current_meta):
                return None
            m.title = title
            m.metadata_ = normalize_chat_metadata(
                chat_id, {**current_meta, **(metadata_updates or {})}
            )
            # Sent unchanged, so the column's onupdate doesn't stamp a new time.
            flag_modified(m, "updated_at")
            await session.commit()
            await session.refresh(m)
            return _chat_to_domain(m)

    async def update_extra_quietly(self, chat_id: str, extra_updates: dict[str, Any]) -> bool:
        """Merge ``extra_updates`` into a chat's ``extra`` without stamping activity.

        For what the runtime keeps beside a chat (a cached prompt suggestion),
        which must not reorder chat lists. The keys are merged in the UPDATE
        itself, so a write that lands at the same moment keeps its own keys
        and its ``updated_at``. Returns False when the chat is gone.
        """
        current = case(
            (func.json_type(ChatModel.extra) == "object", ChatModel.extra),
            else_=func.json("{}"),
        )
        changes: list[Any] = []
        for key, value in extra_updates.items():
            changes += [f'$."{key}"', func.json(json.dumps(value))]
        async with self._sf() as session:
            result = await session.execute(
                update(ChatModel)
                .where(ChatModel.id == chat_id)
                # updated_at set to itself, so the column's onupdate doesn't stamp a new time.
                .values(extra=func.json_set(current, *changes), updated_at=ChatModel.updated_at)
            )
            await session.commit()
        return affected_rows(result) > 0

    async def list_chats(
        self,
        user_id: str,
        *,
        limit: int = 20,
        offset: int = 0,
        workspace_id: str | None = None,
        scope_kind: str | None = None,
        workspace_root: str | None = None,
        workspace_key: str | None = None,
    ) -> list[Chat]:
        async with self._sf() as session:
            stmt = (
                select(ChatModel)
                .where(
                    ChatModel.user_id == user_id,
                    ChatModel.status != "archived",
                )
            )
            if workspace_id is not None:
                stmt = stmt.where(ChatModel.workspace_id == workspace_id)
            stmt = stmt.order_by(
                ChatModel.updated_at.desc(), ChatModel.created_at.desc()
            )
            stmt = stmt.limit(limit).offset(offset)
            result = await session.execute(stmt)
            return [_chat_to_domain(m) for m in result.scalars().all()]

    async def list_chats_across_workspaces(
        self,
        user_id: str,
        *,
        workspace_ids: Sequence[str] | None = None,
        sort: ChatListSort = "recent",
        limit: int = 20,
        offset: int = 0,
    ) -> list[tuple[Chat, str]]:
        """One page of chats from every workspace, or from ``workspace_ids``,
        each paired with its workspace id: pinned chats first, then ``sort``.

        A chat with no workspace is left out, since nothing can open it.
        """
        async with self._sf() as session:
            stmt = select(ChatModel).where(
                ChatModel.user_id == user_id,
                ChatModel.status != "archived",
                ChatModel.workspace_id.is_not(None),
            )
            if workspace_ids is not None:
                stmt = stmt.where(ChatModel.workspace_id.in_(list(workspace_ids)))
            stmt = (
                stmt.order_by(ChatModel.is_pinned.desc(), *_chat_list_order(sort))
                .limit(limit)
                .offset(offset)
            )
            result = await session.execute(stmt)
            return [(_chat_to_domain(m), str(m.workspace_id)) for m in result.scalars().all()]

    async def list_archived_chats(
        self,
        user_id: str,
        *,
        workspace_ids: Sequence[str] | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[tuple[Chat, str]]:
        """The recycle bin: archived chats that kept their conversation, the
        most recently archived first, each paired with its workspace id.

        Chats archived before archiving kept conversations have no segments
        left, so with nothing to restore they are left out.
        """
        async with self._sf() as session:
            stmt = select(ChatModel).where(
                ChatModel.user_id == user_id,
                ChatModel.status == "archived",
                ChatModel.workspace_id.is_not(None),
                _in_user_workspace(),
                select(ChatSegmentModel.chat_id)
                .where(ChatSegmentModel.chat_id == ChatModel.id)
                .exists(),
            )
            if workspace_ids is not None:
                stmt = stmt.where(ChatModel.workspace_id.in_(list(workspace_ids)))
            stmt = (
                stmt.order_by(ChatModel.updated_at.desc(), ChatModel.id)
                .limit(limit)
                .offset(offset)
            )
            result = await session.execute(stmt)
            return [(_chat_to_domain(m), str(m.workspace_id)) for m in result.scalars().all()]

    async def list_archived_chat_ids(
        self,
        user_id: str,
        *,
        workspace_ids: Sequence[str] | None = None,
    ) -> list[str]:
        """Every archived chat, conversation kept or not, for emptying the bin."""
        async with self._sf() as session:
            stmt = select(ChatModel.id).where(
                ChatModel.user_id == user_id,
                ChatModel.status == "archived",
                _in_user_workspace(),
            )
            if workspace_ids is not None:
                stmt = stmt.where(ChatModel.workspace_id.in_(list(workspace_ids)))
            result = await session.execute(stmt)
            return [str(chat_id) for chat_id in result.scalars().all()]

    async def list_storage_facts(self) -> list[dict[str, Any]]:
        """Every chat's project, title, status and last change, archived ones
        and Cairnly's own included: Settings → Storage pairs them with the chat
        folders it measures."""
        async with self._sf() as session:
            result = await session.execute(
                select(
                    ChatModel.id,
                    ChatModel.workspace_id,
                    ChatModel.title,
                    ChatModel.status,
                    ChatModel.updated_at,
                )
            )
            return [
                {
                    "chatId": str(chat_id),
                    "workspaceId": workspace_id,
                    "title": title,
                    "status": status,
                    "updatedAt": updated_at,
                }
                for chat_id, workspace_id, title, status, updated_at in result.all()
            ]

    async def delete_chat(self, chat_id: str, user_id: str) -> bool:
        """Delete the chat row; its segment index and queued prompts cascade."""
        async with self._sf() as session:
            result = await session.execute(
                sa_delete(ChatModel).where(ChatModel.id == chat_id, ChatModel.user_id == user_id)
            )
            await session.commit()
            return bool(affected_rows(result))

    async def list_pinned_chats(
        self,
        user_id: str,
        *,
        workspace_id: str | None = None,
        scope_kind: str | None = None,
        workspace_root: str | None = None,
        workspace_key: str | None = None,
    ) -> list[Chat]:
        async with self._sf() as session:
            stmt = (
                select(ChatModel)
                .where(
                    ChatModel.user_id == user_id,
                    ChatModel.is_pinned == 1,
                    ChatModel.status != "archived",
                )
            )
            if workspace_id is not None:
                stmt = stmt.where(ChatModel.workspace_id == workspace_id)
            stmt = stmt.order_by(
                ChatModel.updated_at.desc(), ChatModel.created_at.desc()
            )
            result = await session.execute(stmt)
            return [_chat_to_domain(m) for m in result.scalars().all()]

    async def search_chats(
        self,
        user_id: str,
        query: str,
        *,
        limit: int = 20,
        workspace_id: str | None = None,
        scope_kind: str | None = None,
        workspace_root: str | None = None,
        workspace_key: str | None = None,
    ) -> list[Chat]:
        pattern = f"%{query.strip()}%"
        async with self._sf() as session:
            stmt = (
                select(ChatModel)
                .where(
                    ChatModel.user_id == user_id,
                    ChatModel.status != "archived",
                    func.coalesce(ChatModel.title, "").like(pattern),
                )
            )
            if workspace_id is not None:
                stmt = stmt.where(ChatModel.workspace_id == workspace_id)
            stmt = stmt.order_by(
                ChatModel.updated_at.desc(), ChatModel.created_at.desc()
            ).limit(limit)
            result = await session.execute(stmt)
            return [_chat_to_domain(m) for m in result.scalars().all()]
