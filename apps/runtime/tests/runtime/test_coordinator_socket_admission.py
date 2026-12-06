"""The owning transport enforces workspace admission before durable queuing."""

from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.runtime.socket_server import RuntimeSocketIOServer
from cairnly_sdk.client.ws_protocol import PromptMessage


@pytest.mark.parametrize("target", ["chat", "workspace"])
async def test_archived_target_cannot_queue_through_runtime_transport(
    tmp_db, tmp_session_factory, runtime_settings, tmp_path, target,
) -> None:
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    server = RuntimeSocketIOServer()
    server.manager = manager
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    try:
        workspace = await manager.workspace_store.upsert(str(tmp_path))
        chat = await manager.chat_repository.create_chat(workspace_id=workspace.id)
        if target == "chat":
            await manager.chat_repository.archive_chat(chat.chat_id)
        else:
            await manager.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
        server._active_chats[chat.chat_id] = asyncio.current_task()
        ack = await server._submit_prompt(
            "desktop", PromptMessage(chat_id=chat.chat_id, prompt="Late message", enqueue=True),
        )
        assert ack.accepted is False
        assert ack.error_code == f"{target}_archived"
        assert await server.prompt_queue_store.list(chat.chat_id) == []
        assert await server.stream_store.load(chat.chat_id) is None
    finally:
        server._active_chats.clear()
        await server.close()
        await manager.close_all()
