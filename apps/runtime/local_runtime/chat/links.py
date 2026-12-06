"""Stable Desktop navigation references, separate from transcript/search storage."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import quote

from local_runtime.schemas.chat import ChatNavigationReference

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager


def chat_url(workspace_id: str, chat_id: str) -> str:
    return f"cairnly://workspace/{quote(workspace_id, safe='')}/chat/{quote(chat_id, safe='')}"


async def navigation_reference(manager: SessionManager, chat_id: str) -> ChatNavigationReference:
    """Where a chat link opens; raises ``KeyError`` for a chat this user cannot open."""
    # Resolve the workspace from persisted ownership, never from link text.
    user_id, _ = await manager.auth.effective_identity()
    chat = await manager.store.get_chat_by_id(chat_id)
    owner, workspace_id = await manager.store.get_chat_ownership(chat_id)
    if owner != user_id or chat.user_id != user_id:
        raise KeyError(chat_id)
    async with manager.workspace_lifecycle_lock(workspace_id):
        chat = await manager.store.get_chat_by_id(chat_id)
        workspace = await manager.workspace_store.get(workspace_id)
        is_manager = (chat_id == manager.manager_thread.chat_id(user_id)
                      and workspace.workspace_key == "cairnly-internal:manager"
                      and chat.metadata.get("cairnly_internal_purpose") == "manager")
        if (workspace.workspace_key or "").startswith("cairnly-internal:") and not is_manager:
            raise KeyError(chat_id)
        from sqlalchemy import select

        from local_runtime.manager.archives import workspace_states
        from local_runtime.manager.desktop_metadata import desktop_metadata
        from local_runtime.persistence.sql.models import ChatModel
        state = (await workspace_states(manager.manager_thread, user_id)).get(workspace_id)
        async with manager.session_factory() as session:
            foreign = set((await session.scalars(select(ChatModel.workspace_id).where(ChatModel.user_id != user_id))).all())
        registered = {row.id: row for row in await manager.workspace_store.list() if row.id not in foreign}
        metadata = await asyncio.to_thread(desktop_metadata, manager.settings.resolved_data_dir, workspace, registered)
        await manager.manager_thread._require_identity(user_id)
        return ChatNavigationReference(
            chat_id=chat_id, workspace_id=workspace_id, chat_url=chat_url(workspace_id, chat_id),
            title=chat.title, status=chat.status, workspace_root=workspace.workspace_root,
            workspace_key=workspace.workspace_key,
            workspace_name=workspace.client_context.get("manager_workspace_name")
            or (workspace.worktree or {}).get("workspaceName") or Path(workspace.workspace_root).name,
            workspace_archived=bool(state and state["deleted"]),
            archive_updated_at=state["updated_at"] if state else None,
            is_manager=is_manager, created_at=workspace.created_at or "", updated_at=workspace.updated_at or "",
            **metadata,
        )
