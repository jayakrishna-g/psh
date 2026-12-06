"""End-to-end shape tests for chat-row creation under the new schema.

Tests that ``ChatRepository.create_chat`` no longer persists derived path
data (cwd / scope / mcp_config_path / instructions_path) — those fields
are owned by the workspace row keyed by ``workspace_id``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from local_runtime.auth.facade import AuthFacade
from local_runtime.chat.repository import ChatRepository
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.schemas.common import ClientContext, ComposerPreferences
from local_runtime.settings import RuntimeSettings
from cairnly_sdk.chat import ChatService


@pytest.mark.asyncio
async def test_create_chat_persists_no_path_data(tmp_path: Path, tmp_session_factory) -> None:
    db_path = tmp_path / "test.db"
    session_factory = tmp_session_factory
    db_conn = await open_db(db_path)

    settings = RuntimeSettings(default_cwd=tmp_path, db_path=db_path)
    workspace_store = WorkspaceStore(session_factory)
    chat_store = SqliteChatStore(session_factory)
    chat_service = ChatService(store=chat_store)
    auth = AuthFacade(settings, db_conn, session_factory=session_factory)
    gateway = GatewayProxy(settings, auth)
    message_store = MessageStore(
        data_root=tmp_path / "data",
        sessionmaker=session_factory,
    )
    meta_store = ChatMetaStore(data_root=tmp_path / "data")

    workspace_root = tmp_path / "project"
    workspace_root.mkdir()
    ws = await workspace_store.upsert(
        str(workspace_root),
        cwd=str(workspace_root),
    )

    repo = ChatRepository(
        settings=settings,
        store=chat_store,
        chat_service=chat_service,
        message_store=message_store,
        chat_meta_store=meta_store,
        auth=auth,
        gateway=gateway,
        workspace_store=workspace_store,
        session_factory=session_factory,
    )

    chat = await repo.create_chat(
        workspace_id=ws.id,
        title="Test",
        composer_preferences=ComposerPreferences(mode="edit", llm_id="gpt-5.4"),
        client_context=ClientContext(host_client="desktop", platform="darwin", shell="zsh"),
        gateway_url="http://localhost:1234",
        user_id="user-1",
    )

    assert chat.title == "Test"
    extra = chat.extra or {}
    assert "scope" not in extra
    assert "cwd" not in extra
    assert "mcp_config_path" not in extra
    assert "instructions_path" not in extra
    # Host metadata is allowed.
    assert extra["client_context"]["host_client"] == "desktop"
    assert extra["client_context"]["platform"] == "darwin"

    # Meta.json file should exist.
    meta_path = (
        tmp_path / "data" / "workspaces" / ws.id / "chats" / chat.chat_id / "meta.json"
    )
    assert meta_path.exists()
    body = json.loads(meta_path.read_text())
    assert body["chat_id"] == chat.chat_id
    assert body["workspace_id"] == ws.id
    assert body["turn_count"] == 0

    await db_conn.close()


@pytest.mark.asyncio
async def test_create_chat_inherits_registered_workspace_context(
    tmp_path: Path, tmp_session_factory,
) -> None:
    db_path = tmp_path / "test.db"
    session_factory = tmp_session_factory
    db_conn = await open_db(db_path)

    settings = RuntimeSettings(default_cwd=tmp_path, db_path=db_path)
    workspace_store = WorkspaceStore(session_factory)
    chat_store = SqliteChatStore(session_factory)
    chat_service = ChatService(store=chat_store)
    auth = AuthFacade(settings, db_conn, session_factory=session_factory)
    gateway = GatewayProxy(settings, auth)
    message_store = MessageStore(
        data_root=tmp_path / "data",
        sessionmaker=session_factory,
    )
    meta_store = ChatMetaStore(data_root=tmp_path / "data")

    workspace_root = tmp_path / "project"
    workspace_root.mkdir()
    ws = await workspace_store.upsert(
        str(workspace_root),
        cwd=str(workspace_root),
        client_context={
            "host_client": "desktop",
            "client_name": "Cairnly Desktop",
            "platform": "linux",
            "shell": "/bin/bash",
        },
    )
    repo = ChatRepository(
        settings=settings,
        store=chat_store,
        chat_service=chat_service,
        message_store=message_store,
        chat_meta_store=meta_store,
        auth=auth,
        gateway=gateway,
        workspace_store=workspace_store,
        session_factory=session_factory,
    )

    chat = await repo.create_chat(
        workspace_id=ws.id,
        title="Remote chat",
        composer_preferences=ComposerPreferences(mode="edit", llm_id="gpt-5.4"),
        user_id="user-1",
    )

    context = (chat.extra or {})["client_context"]
    assert context["host_client"] == "desktop"
    assert context["client_name"] == "Cairnly Desktop"
    assert context["platform"] == "linux"
    assert context["shell"] == "/bin/bash"

    await db_conn.close()


@pytest.mark.asyncio
async def test_create_chat_requires_existing_workspace(tmp_path: Path, tmp_session_factory) -> None:
    db_path = tmp_path / "test.db"
    session_factory = tmp_session_factory
    db_conn = await open_db(db_path)

    settings = RuntimeSettings(default_cwd=tmp_path, db_path=db_path)
    workspace_store = WorkspaceStore(session_factory)
    chat_store = SqliteChatStore(session_factory)
    chat_service = ChatService(store=chat_store)
    auth = AuthFacade(settings, db_conn, session_factory=session_factory)
    gateway = GatewayProxy(settings, auth)
    message_store = MessageStore(
        data_root=tmp_path / "data",
        sessionmaker=session_factory,
    )
    meta_store = ChatMetaStore(data_root=tmp_path / "data")

    repo = ChatRepository(
        settings=settings,
        store=chat_store,
        chat_service=chat_service,
        message_store=message_store,
        chat_meta_store=meta_store,
        auth=auth,
        gateway=gateway,
        workspace_store=workspace_store,
        session_factory=session_factory,
    )

    with pytest.raises(LookupError, match="not registered"):
        await repo.create_chat(
            workspace_id="ws_does_not_exist",
            user_id="user-1",
            composer_preferences=ComposerPreferences(mode="edit", llm_id="gpt-5.4"),
        )

    await db_conn.close()
