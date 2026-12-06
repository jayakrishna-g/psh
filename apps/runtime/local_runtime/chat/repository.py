"""API-owned chat CRUD.

Runs chat-table CRUD against SQLite. Workspace path data is **not** carried on
the chat — every chat has a ``workspace_id`` foreign key into ``workspace``,
and the workspace row is the single source for ``workspace_root`` /
``mcp_config_path``. Message bodies live on disk as JSONL segments
(:class:`~local_runtime.persistence.chat.message_store.MessageStore`).

On ``create_chat`` we initialize the on-disk segment folder and ``meta.json``
so the first turn can append without an extra round-trip. ``archive_chat``
keeps both, so the chat can come back from the recycle bin (``restore_chat``);
``purge_chat`` deletes it for good.

Variants / regenerate trees are gone: segments are linear. Branching is via
``fork_chat``, which produces a fresh chat with its own segment-000 and a
back-pointer in ``chat.metadata.forked_from_*``.
"""

from __future__ import annotations

import shutil
import uuid
from collections.abc import Awaitable, Callable, Sequence
from contextlib import nullcontext
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, cast

import structlog
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from cairnly_sdk.chat import Chat, ChatService

from local_runtime.auth.facade import AuthFacade
from local_runtime.chat.goal.store import METADATA_KEY as GOAL_METADATA_KEY
from local_runtime.chat.titles import TITLE_PLACEHOLDER, TITLE_SOURCE_KEY, TITLE_USER
from local_runtime.composer import normalize_composer_preferences
from local_runtime.context import normalize_client_context
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.manager.archives import workspace_archived
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.chat.request_recovery import RecoveryStore
from local_runtime.persistence.chat.ui_window import HistoryWindow
from local_runtime.persistence.files.file_layout import chat_dir
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.schemas.chat import ChatListSort
from local_runtime.schemas.common import ClientContext, ComposerPreferences
from local_runtime.scratchpad.schema import ScratchRefInput
from local_runtime.scratchpad.service import ScratchpadService
from local_runtime.settings import RuntimeSettings

if TYPE_CHECKING:
    from cairnly_sdk.core.composer import ComposerPreferences as SdkComposerPreferences

logger = structlog.get_logger(__name__)


# When the user marked the chat done, in the chat's ``extra``; None once undone.
CHAT_DONE_AT_KEY = "done_at"


class ChatRepository:
    """Chat-row CRUD + on-disk segment / meta initialization."""

    def __init__(
        self,
        *,
        settings: RuntimeSettings,
        store: SqliteChatStore,
        chat_service: ChatService,
        message_store: MessageStore,
        chat_meta_store: ChatMetaStore,
        auth: AuthFacade,
        gateway: GatewayProxy,
        workspace_store: WorkspaceStore,
        session_factory: async_sessionmaker[AsyncSession],
        scratchpad: ScratchpadService | None = None,
        workspace_lifecycle_lock: Callable[[str], Any] | None = None,
    ) -> None:
        self._settings = settings
        self._store = store
        self._chat_service = chat_service
        self._message_store = message_store
        self._meta_store = chat_meta_store
        self._auth = auth
        self._gateway = gateway
        self._workspace_store = workspace_store
        self._session_factory = session_factory
        self._scratchpad = scratchpad
        self._workspace_lifecycle_lock = workspace_lifecycle_lock or (lambda _id: nullcontext())
        # Optional runtime-owned derived-state invalidation. Archival remains
        # independent of whether the Manager feature is currently enabled.
        self.on_archive: Callable[[str, str], Awaitable[None]] | None = None
        self.context_index = None

    @property
    def session_factory(self) -> async_sessionmaker[AsyncSession]:
        return self._session_factory

    async def _workspace_id_for(self, chat_id: str) -> str:
        async with self._session_factory() as session:
            result = await session.execute(
                select(ChatModel.workspace_id).where(ChatModel.id == chat_id)
            )
            ws_id = result.scalar_one_or_none()
        if not ws_id:
            raise KeyError(f"Chat {chat_id!r} has no workspace_id — cannot resolve segment path.")
        return str(ws_id)

    async def create_chat(
        self,
        *,
        workspace_id: str,
        title: str | None = None,
        title_is_placeholder: bool = False,
        composer_preferences: ComposerPreferences | dict[str, Any] | None = None,
        client_context: ClientContext | dict[str, Any] | None = None,
        gateway_url: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
        admission_policy: Callable[[], Awaitable[None]] | None = None,
    ) -> Chat:
        """Create a chat row + on-disk folder + meta.json. Returns the chat."""
        # The workspace row owns both path data and the execution environment.
        # Callers may override client metadata explicitly, but clients that only
        # know a workspace id inherit the context captured at registration.
        workspace = await self._workspace_store.get_required(workspace_id)
        if workspace.workspace_key == "cairnly-internal:manager":
            raise PermissionError("Internal Manager workspace cannot host ordinary worker chats")

        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        normalized_preferences = normalize_composer_preferences(composer_preferences)
        normalized_client_context = normalize_client_context(
            client_context if client_context is not None else workspace.client_context,
            default_host_client="other",
        )

        extra: dict[str, Any] = {
            "client_context": normalized_client_context.model_dump(mode="python"),
        }
        if gateway_url:
            extra["gateway_url"] = gateway_url

        metadata: dict[str, Any] = {
            "composer_preferences": normalized_preferences.model_dump(mode="python"),
            "platform": normalized_client_context.host_client,
        }
        if title_is_placeholder and title:
            # The runtime names the chat from its first prompt (chat/titles.py).
            metadata[TITLE_SOURCE_KEY] = TITLE_PLACEHOLDER
        async with self._workspace_lifecycle_lock(workspace_id):
            if await workspace_archived(self, effective_user_id, workspace_id):
                raise PermissionError("Workspace is archived; restore it before creating chats")
            if admission_policy is not None:
                await admission_policy()
            chat = await self._store.create_chat(
                user_id=effective_user_id,
                title=title,
                metadata=metadata,
                extra=extra,
                workspace_id=workspace_id,
            )

            await self._message_store.init_chat(
                workspace_id=workspace_id,
                chat_id=chat.chat_id,
            )
            self._meta_store.init_chat(workspace_id=workspace_id, chat_id=chat.chat_id)
        return chat

    async def list_chats(
        self,
        *,
        workspace_id: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
        limit: int = 20,
    ) -> list[Chat]:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        return await self._store.list_chats(
            effective_user_id,
            limit=max(limit, 1),
            offset=0,
            workspace_id=workspace_id,
        )

    async def list_chats_across_workspaces(
        self,
        *,
        workspace_ids: Sequence[str] | None = None,
        sort: ChatListSort = "recent",
        limit: int = 20,
        offset: int = 0,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> list[tuple[Chat, str]]:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        return await self._store.list_chats_across_workspaces(
            effective_user_id,
            workspace_ids=workspace_ids,
            sort=sort,
            limit=max(limit, 1),
            offset=max(offset, 0),
        )

    async def latest_chat(
        self,
        *,
        workspace_id: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> Chat | None:
        chats = await self.list_chats(
            workspace_id=workspace_id,
            user_id=user_id,
            user_email=user_email,
            limit=1,
        )
        return chats[0] if chats else None

    async def pinned_chats(
        self,
        *,
        workspace_id: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> list[Chat]:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        return await self._store.list_pinned_chats(
            effective_user_id,
            workspace_id=workspace_id,
        )

    async def search_chats(
        self,
        query: str,
        *,
        workspace_id: str | None = None,
        workspace_ids: Sequence[str] | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
        limit: int = 20,
    ) -> list[Chat]:
        chats, _ = await self.search_chat_page(
            query, workspace_id=workspace_id, workspace_ids=workspace_ids,
            user_id=user_id, user_email=user_email, limit=limit,
        )
        return chats

    async def search_chat_page(
        self,
        query: str,
        *,
        workspace_id: str | None = None,
        workspace_ids: Sequence[str] | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
        limit: int = 20,
    ) -> tuple[list[Chat], int]:
        """Matching chats plus how many readable chats the index has not reached yet."""
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        if self.context_index is not None:
            ids, pending = await self.context_index.search_chat_page(
                effective_user_id, query.strip(), limit=limit,
                workspace_ids=[workspace_id] if workspace_id is not None else workspace_ids,
            )
            return await self._store.get_active_chats(effective_user_id, ids), pending
        return await self._store.search_chats(
            effective_user_id,
            query.strip(),
            limit=limit,
            workspace_id=workspace_id,
        ), 0

    async def get_chat(
        self,
        chat_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> Chat:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        return await self._chat_service.get_chat(chat_id, effective_user_id)

    async def set_chat_done(
        self,
        chat_id: str,
        done: bool,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> Chat:
        """Mark a chat done, or not, without counting as activity.

        ``done_at`` lives in ``extra`` and is written quietly, so the chat keeps
        its place in recent lists. Clients treat the chat as done only while
        nothing has happened since, so its next turn brings it back on its own.
        """
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        # A chat this user cannot see raises KeyError, as update_chat does.
        await self._store.get_chat(chat_id, effective_user_id)
        done_at = datetime.now(UTC).isoformat() if done else None
        await self._store.update_extra_quietly(chat_id, {CHAT_DONE_AT_KEY: done_at})
        return await self._store.get_chat(chat_id, effective_user_id)

    async def get_chat_workspace_id(self, chat_id: str) -> str | None:
        """Return the workspace_id the chat belongs to, or None if not found."""
        try:
            return await self._workspace_id_for(chat_id)
        except KeyError:
            return None

    async def get_ui_messages(
        self,
        chat_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> list[dict[str, Any]]:
        await self.get_chat(chat_id, user_id=user_id, user_email=user_email)
        workspace_id = await self._workspace_id_for(chat_id)
        return await self._message_store.read_ui_history(
            workspace_id=workspace_id,
            chat_id=chat_id,
        )

    async def get_ui_window(
        self,
        chat_id: str,
        *,
        turns: int | None,
        before: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> HistoryWindow:
        """The newest ``turns`` turns' UI lines (all when None), or those before ``before``."""
        await self.get_chat(chat_id, user_id=user_id, user_email=user_email)
        workspace_id = await self._workspace_id_for(chat_id)
        return await self._message_store.read_ui_window(
            workspace_id=workspace_id,
            chat_id=chat_id,
            turns=turns,
            before=before,
        )

    async def update_chat(
        self,
        chat_id: str,
        *,
        title: str | None = None,
        title_is_placeholder: bool = False,
        is_pinned: bool | None = None,
        composer_preferences: ComposerPreferences | dict[str, Any] | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> Chat:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        # A title sent here is a rename, which the runtime never replaces with
        # a generated one, unless the client marks it a placeholder.
        metadata_updates = (
            {TITLE_SOURCE_KEY: TITLE_PLACEHOLDER if title_is_placeholder else TITLE_USER}
            if title is not None
            else None
        )
        normalized = None
        if composer_preferences is not None:
            normalized = normalize_composer_preferences(composer_preferences)
            current = await self._chat_service.get_chat(chat_id, effective_user_id)
            if current.metadata.get("cairnly_internal_purpose") == "manager":
                if normalized.mode not in {None, "plan", "edit"}:
                    raise ValueError("Manager workers use plan or edit mode")
                # Space Assistant runs on Cairnly: its tools are the runtime's own.
                normalized = normalized.model_copy(update={
                    "mode": "edit", "auto_mode": True, "extra_tool_server_ids": [],
                    "enabled_runtime_default_mcp_server_ids": [], "harness_id": "cairnly", "harness_options": {},
                })
        return await self._chat_service.update_chat(
            chat_id,
            effective_user_id,
            title=title,
            is_pinned=is_pinned,
            # The SDK stores whatever model it gets with model_dump(); the
            # runtime's preferences carry fields the SDK's model does not.
            composer_preferences=cast(
                "SdkComposerPreferences | None",
                normalized,
            ),
            metadata_updates=metadata_updates,
        )

    async def last_message_id(self, chat_id: str) -> str | None:
        """The id of the chat's newest message, or None while it has none.

        What a fork has to end at: ``fork_chat`` takes the message to stop at,
        so branching a chat from its own end means naming this. The scheduler
        uses it to branch the previous run's chat without a user picking a
        message -- there is one sensible point in an unattended run, the end.

        Reads through ``read_ui_window`` rather than the raw segments so it
        sees what a transcript sees: a message a later compaction carried, or
        one an edit dropped, is not the chat's newest message.
        """
        window = await self._message_store.read_ui_window(
            workspace_id=await self._workspace_id_for(chat_id),
            chat_id=chat_id,
            turns=None,
        )
        for line in reversed(window.lines):
            # A turn_meta line stands in for a turn that produced no model
            # message; a fork ending there is still a fork of the whole chat.
            if line.get("kind") in ("model_message", "turn_meta"):
                message_id = line.get("id")
                return str(message_id) if message_id else None
        return None

    async def fork_chat(
        self,
        chat_id: str,
        fork_at_message_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> Chat:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        source = await self._chat_service.get_chat(chat_id, effective_user_id)
        if source.metadata.get("cairnly_internal_purpose") == "manager":
            raise PermissionError("Space Assistant cannot be forked into an execution chat")
        workspace_id = await self._workspace_id_for(chat_id)
        async with self._workspace_lifecycle_lock(workspace_id):
            source = await self._chat_service.get_chat(chat_id, effective_user_id)
            if source.status != "active":
                raise PermissionError("Chat is archived; restore it before forking")
            if await workspace_archived(self, effective_user_id, workspace_id):
                raise PermissionError("Workspace is archived; restore it before forking chats")
            forked_metadata = {
                **(source.metadata or {}),
                "forked_from_id": chat_id,
                "forked_from_msg": fork_at_message_id,
            }
            # An external agent's session is not shared: two chats would write
            # into one. The fork's agent starts a new session, handed the
            # conversation as on any switch of agent.
            from local_runtime.acp.external import LEGACY_SESSION_KEY, SESSIONS_KEY

            forked_metadata.pop(SESSIONS_KEY, None)
            forked_metadata.pop(LEGACY_SESSION_KEY, None)
            # A goal belongs to one conversation and uses its own history.
            # Forks must not inherit the parent's condition or token baseline.
            forked_metadata.pop(GOAL_METADATA_KEY, None)
            forked_extra = dict(source.extra or {})
            target_chat_id = f"chat_{uuid.uuid4().hex[:12]}"

            # Prepare every file-backed component before publishing the target
            # Chat row. If preparation fails, the random ID stays unreachable.
            prepared = await self._message_store.prepare_fork_segments(
                workspace_id=workspace_id,
                source_chat_id=chat_id,
                target_chat_id=target_chat_id,
                fork_at_message_id=fork_at_message_id,
            )
            self._meta_store.init_chat(workspace_id=workspace_id, chat_id=target_chat_id)
            if self._scratchpad is not None:
                refs = [
                    ScratchRefInput(
                        scratch_type=part["scratch_type"],
                        ref_id=part["ref_id"],
                    )
                    for part in prepared.scratch_refs
                ]
                await self._scratchpad.prepare_fork_chat(workspace_id, chat_id, target_chat_id, refs)

            # Chat and segment index rows become visible in one transaction.
            return await self._store.create_chat_with_segments(
                user_id=effective_user_id,
                chat_id=target_chat_id,
                segment_rows=[segment.as_insert_values() for segment in prepared.segments],
                title=f"{source.title} (fork)" if source.title else None,
                metadata=forked_metadata,
                extra=forked_extra,
                workspace_id=workspace_id,
            )

    async def archive_chat(
        self,
        chat_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> None:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        chat = await self._chat_service.get_chat(chat_id, effective_user_id)
        if chat.metadata.get("cairnly_internal_purpose") == "manager":
            raise PermissionError("Disable the Space Assistant experiment to stop its supervisor")
        try:
            workspace_id = await self._workspace_id_for(chat_id)
        except KeyError:
            workspace_id = None
        await self._chat_service.archive_chat(chat_id, effective_user_id)
        await RecoveryStore(self._settings.resolved_data_dir).delete_chat(chat_id)
        if workspace_id is not None:
            # The conversation stays for the recycle bin. A turn suspended at
            # an approval ends with the chat's agent, so its sidecar goes.
            await self._message_store.clear_pending_approval(
                workspace_id=workspace_id,
                chat_id=chat_id,
            )
        if self.on_archive is not None:
            await self.on_archive(effective_user_id, chat_id)

    async def list_archived_chats(
        self,
        *,
        workspace_ids: Sequence[str] | None = None,
        limit: int = 50,
        offset: int = 0,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> list[tuple[Chat, str]]:
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        return await self._store.list_archived_chats(
            effective_user_id,
            workspace_ids=workspace_ids,
            limit=max(limit, 1),
            offset=max(offset, 0),
        )

    async def restore_chat(
        self,
        chat_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
        admission_policy: Callable[[], Awaitable[None]] | None = None,
    ) -> Chat:
        """Bring an archived chat back; restoring an active chat changes nothing."""
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        workspace_id = await self._workspace_id_for(chat_id)
        async with self._workspace_lifecycle_lock(workspace_id):
            chat = await self._chat_service.get_chat(chat_id, effective_user_id)
            if await workspace_archived(self, effective_user_id, workspace_id):
                raise PermissionError("Workspace is archived; restore it before restoring chats")
            # Revalidate caller authority after the lock wait, before changing
            # either recovery admission or the archived chat's status.
            if admission_policy is not None:
                await admission_policy()
            await RecoveryStore(self._settings.resolved_data_dir).restore_chat(chat_id)
            if chat.status != "archived":
                return chat
            return await self._store.update_chat(chat_id, effective_user_id, status="active")

    async def purge_chat(
        self,
        chat_id: str,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> None:
        """Delete an archived chat for good: its conversation, files and row.

        Only an archived chat can go, so a stray call cannot erase live work.
        """
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        chat = await self._chat_service.get_chat(chat_id, effective_user_id)
        if chat.status != "archived":
            raise ValueError("Only an archived chat can be deleted permanently")
        await self._erase_chat(chat_id, effective_user_id)

    async def purge_archived_chats(
        self,
        *,
        workspace_ids: Sequence[str] | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> int:
        """Empty the recycle bin; returns how many chats were deleted."""
        effective_user_id, _ = await self._auth.effective_identity(
            user_id=user_id, user_email=user_email
        )
        chat_ids = await self._store.list_archived_chat_ids(
            effective_user_id, workspace_ids=workspace_ids
        )
        purged = 0
        for chat_id in chat_ids:
            purged += await self._erase_chat(chat_id, effective_user_id, skip_non_archived=True)
        return purged

    async def _erase_chat(
        self, chat_id: str, user_id: str, *, skip_non_archived: bool = False,
    ) -> bool:
        try:
            workspace_id = await self._workspace_id_for(chat_id)
        except KeyError:
            if skip_non_archived:
                return False
            raise
        async with self._workspace_lifecycle_lock(workspace_id):
            try:
                chat = await self._store.get_chat(chat_id, user_id)
            except KeyError:
                if skip_non_archived:
                    return False
                raise
            if chat.status != "archived":
                if skip_non_archived:
                    return False
                raise ValueError("Only an archived chat can be deleted permanently")
            await self._message_store.delete_chat(workspace_id=workspace_id, chat_id=chat_id)
            # Plans, the submission ledger and anything else the chat kept. A
            # failure keeps the row, so the chat stays in the bin rather than
            # leaving files that chat recovery would bring back as a live chat.
            folder = chat_dir(self._settings.resolved_data_dir, workspace_id, chat_id)
            if folder.exists():
                shutil.rmtree(folder)
            await RecoveryStore(self._settings.resolved_data_dir).delete_chat(chat_id)
            return await self._store.delete_chat(chat_id, user_id)
