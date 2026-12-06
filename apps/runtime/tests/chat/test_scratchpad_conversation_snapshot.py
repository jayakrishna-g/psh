from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.settings import RuntimeSettings


@pytest.mark.asyncio
async def test_session_manager_builds_conversation_snapshot_from_authenticated_ui_history(
    tmp_path: Path,
) -> None:
    settings = RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "runtime.db")
    manager = SessionManager(settings, MagicMock(), session_factory=MagicMock())
    manager.chat_repository = SimpleNamespace(
        get_chat=AsyncMock(
            return_value=SimpleNamespace(
                title="  Roadmap\nreview  ",
                created_at=datetime(2026, 8, 20, 11, 55, tzinfo=UTC),
            )
        ),
        get_chat_workspace_id=AsyncMock(return_value="ws_test123"),
        get_ui_messages=AsyncMock(
            return_value=[
                {
                    "kind": "turn_meta",
                    "id": "turn_test123",
                    "ts": "2026-08-20T12:05:00+00:00",
                    "ui": {"content": "Done"},
                }
            ]
        ),
    )
    manager.workspace_store = SimpleNamespace(
        get=AsyncMock(
            return_value=SimpleNamespace(
                cwd="/projects/roadmap",
                workspace_root="/projects/roadmap",
            )
        )
    )

    snapshot = await manager._scratchpad_conversation_snapshot(
        "ws_test123",
        "chat_source123",
    )

    assert snapshot.display_name == "Roadmap review"
    assert b'- Title: "Roadmap review"' in snapshot.content
    assert b'- Started at: "2026-08-20T11:55:00+00:00"' in snapshot.content
    assert b'- Last message at: "2026-08-20T12:05:00+00:00"' in snapshot.content
    assert b'- Workspace path: "/projects/roadmap"' in snapshot.content
    assert b"## Cairnly\n\nDone" in snapshot.content


@pytest.mark.asyncio
async def test_session_manager_reads_a_source_conversation_from_another_workspace(
    tmp_path: Path,
) -> None:
    settings = RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "runtime.db")
    manager = SessionManager(settings, MagicMock(), session_factory=MagicMock())
    manager.chat_repository = SimpleNamespace(
        get_chat=AsyncMock(
            return_value=SimpleNamespace(
                title="Private",
                created_at=datetime(2026, 8, 19, 9, 30, tzinfo=UTC),
            )
        ),
        get_chat_workspace_id=AsyncMock(return_value="ws_other123"),
        get_ui_messages=AsyncMock(return_value=[]),
    )
    manager.workspace_store = SimpleNamespace(
        get=AsyncMock(
            return_value=SimpleNamespace(
                cwd="/projects/private",
                workspace_root="/projects/private",
            )
        )
    )

    snapshot = await manager._scratchpad_conversation_snapshot(
        "ws_test123",
        "chat_source123",
    )

    assert snapshot.display_name == "Private"
    assert b'- Workspace path: "/projects/private"' in snapshot.content
    manager.chat_repository.get_ui_messages.assert_awaited_once_with("chat_source123")
    manager.chat_repository.get_chat_workspace_id.assert_awaited_once_with("chat_source123")
    manager.workspace_store.get.assert_awaited_once_with("ws_other123")


@pytest.mark.asyncio
async def test_session_manager_lists_current_user_conversations_across_runtime_workspaces(
    tmp_path: Path,
) -> None:
    settings = RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "runtime.db")
    manager = SessionManager(settings, MagicMock(), session_factory=MagicMock())
    chat = SimpleNamespace(
        chat_id="chat_source123",
        title="Architecture review",
        created_at=None,
        updated_at=None,
    )
    manager.chat_repository = SimpleNamespace(
        list_chats=AsyncMock(return_value=[chat]),
        search_chats=AsyncMock(return_value=[]),
        get_chat_workspace_id=AsyncMock(return_value="ws_other123"),
    )
    manager.workspace_store = SimpleNamespace(
        get=AsyncMock(
            return_value=SimpleNamespace(
                cwd="/projects/other-project",
                workspace_root="/projects/other-project",
            )
        )
    )

    candidates = await manager._scratchpad_conversation_catalog(None, 50)

    assert candidates[0].chat_id == "chat_source123"
    assert candidates[0].workspace_id == "ws_other123"
    assert candidates[0].workspace_label == "other-project"
    manager.chat_repository.list_chats.assert_awaited_once_with(limit=50)
