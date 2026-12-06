"""Confirmation-gated database rebuild from durable chat files."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
from local_runtime.persistence.chat.recovery import ChatHistoryRecovery, RecoveryWorkspace
from local_runtime.persistence.sql import rebuild as rebuild_module
from local_runtime.persistence.sql.models import (
    AuthTokenModel,
    ChatModel,
    ChatSegmentModel,
)
from local_runtime.persistence.sql.rebuild import (
    DatabaseFilesInUseError,
    DatabaseRebuildConfirmationError,
    rebuild_database_from_chat_files,
)
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from sqlalchemy import select


def _write_file_chat(root: Path) -> None:
    folder = root / "workspaces" / "ws-1" / "chats" / "chat-file"
    folder.mkdir(parents=True)
    (folder / "meta.json").write_text(
        json.dumps(
            {
                "chat_id": "chat-file",
                "workspace_id": "ws-1",
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-01T00:01:00+00:00",
            }
        ),
        encoding="utf-8",
    )
    (folder / "segment-000.jsonl").write_text(
        json.dumps(
            {
                "kind": "model_message",
                "id": "msg-1",
                "ts": "2026-01-01T00:00:00+00:00",
                "payload": {
                    "kind": "request",
                    "parts": [
                        {
                            "part_kind": "user-prompt",
                            "content": "Recover this conversation",
                            "timestamp": "2026-01-01T00:00:00+00:00",
                        }
                    ],
                },
            }
        )
        + "\n",
        encoding="utf-8",
    )


def test_windows_replaceability_probe_retries_transient_lock(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    db_path.write_bytes(b"database")
    attempts = 0

    def probe(_path: Path) -> None:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise PermissionError("temporarily locked")

    monkeypatch.setattr(rebuild_module.sys, "platform", "win32")
    monkeypatch.setattr(rebuild_module, "_probe_windows_delete_share", probe)
    monkeypatch.setattr(rebuild_module.time, "sleep", lambda _delay: None)

    rebuild_module._assert_database_files_replaceable(db_path)

    assert attempts == 3


def test_windows_replaceability_probe_reports_persistent_lock(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    db_path.write_bytes(b"database")

    def probe(_path: Path) -> None:
        raise PermissionError("locked")

    monkeypatch.setattr(rebuild_module.sys, "platform", "win32")
    monkeypatch.setattr(rebuild_module, "_probe_windows_delete_share", probe)
    monkeypatch.setattr(rebuild_module.time, "sleep", lambda _delay: None)

    with pytest.raises(DatabaseFilesInUseError, match="Windows still has cairnly.db open"):
        rebuild_module._assert_database_files_replaceable(db_path, attempts=2)


@pytest.mark.asyncio
async def test_rebuild_requires_explicit_confirmation(tmp_path: Path) -> None:
    db_path = tmp_path / "cairnly.db"
    db_path.write_bytes(b"original database bytes")

    with pytest.raises(DatabaseRebuildConfirmationError):
        await rebuild_database_from_chat_files(
            data_root=tmp_path,
            db_path=db_path,
            owner_user_id="user-1",
            workspaces=[],
            confirmed=False,
        )

    assert db_path.read_bytes() == b"original database bytes"
    assert not list(tmp_path.glob("cairnly.db.pre-rebuild-*"))


@pytest.mark.asyncio
async def test_rebuild_refuses_locked_database_before_preserving_or_replacing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    original = b"original database bytes"
    db_path.write_bytes(original)

    def fail_replaceability_probe(_db_path: Path, *, attempts: int = 10) -> None:
        raise DatabaseFilesInUseError("Windows still has cairnly.db open")

    monkeypatch.setattr(
        rebuild_module,
        "_assert_database_files_replaceable",
        fail_replaceability_probe,
    )

    with pytest.raises(DatabaseFilesInUseError, match="still has cairnly.db open"):
        await rebuild_database_from_chat_files(
            data_root=tmp_path,
            db_path=db_path,
            owner_user_id=None,
            workspaces=[],
            confirmed=True,
        )

    assert db_path.read_bytes() == original
    assert not list(tmp_path.glob("cairnly.db.pre-rebuild-*"))
    assert not (tmp_path / ".cairnly.db.rebuild.tmp").exists()


@pytest.mark.asyncio
async def test_rebuild_preserves_old_database_and_recovers_chat_files(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    old_engine = await create_engine(db_path)
    await init_tables(old_engine)
    old_sf = create_session_factory(old_engine)
    async with old_sf() as session:
        session.add(
            AuthTokenModel(
                id="auth-old",
                provider="supabase",
                data={"access_token": "preserved-only-in-backup"},
                created_at="2026-01-01T00:00:00+00:00",
                updated_at="2026-01-01T00:00:00+00:00",
            )
        )
        await session.commit()
    await old_engine.dispose()
    _write_file_chat(tmp_path)

    result = await rebuild_database_from_chat_files(
        data_root=tmp_path,
        db_path=db_path,
        owner_user_id="user-1",
        workspaces=[
            RecoveryWorkspace(
                workspace_id="ws-1",
                workspace_root=str(tmp_path / "workspace"),
                workspace_key="local://workspace",
            )
        ],
        confirmed=True,
    )

    assert result.recovered_workspace_count == 1
    assert result.recovered_chat_count == 1
    assert result.recovered_segment_count == 1
    assert result.chat_recovery_deferred is False
    preserved = Path(result.preserved_database_path)
    assert preserved.exists()
    with sqlite3.connect(preserved) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
        assert conn.execute("SELECT id FROM auth_token").fetchone() == ("auth-old",)

    rebuilt_engine = await create_engine(db_path)
    rebuilt_sf = create_session_factory(rebuilt_engine)
    async with rebuilt_sf() as session:
        chat = await session.get(ChatModel, "chat-file")
        assert chat is not None
        assert chat.user_id == "user-1"
        assert chat.status == "active"
        assert chat.is_pinned == 0
        segments = list(
            (await session.execute(select(ChatSegmentModel))).scalars().all()
        )
        assert [(segment.chat_id, segment.seq) for segment in segments] == [
            ("chat-file", 0)
        ]
        assert await session.get(AuthTokenModel, "auth-old") is None
    await rebuilt_engine.dispose()


@pytest.mark.asyncio
async def test_rebuild_without_cached_identity_defers_chat_recovery(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    _write_file_chat(tmp_path)

    result = await rebuild_database_from_chat_files(
        data_root=tmp_path,
        db_path=db_path,
        owner_user_id=None,
        workspaces=[],
        confirmed=True,
    )

    assert result.recovered_chat_count == 0
    assert result.chat_recovery_deferred is True
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)


@pytest.mark.asyncio
async def test_rebuild_recovery_failure_leaves_original_database_installed(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cairnly.db"
    old_engine = await create_engine(db_path)
    await init_tables(old_engine)
    await old_engine.dispose()
    original_bytes = db_path.read_bytes()
    _write_file_chat(tmp_path)

    async def fail_recovery(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("synthetic chat recovery failure")

    monkeypatch.setattr(ChatHistoryRecovery, "recover", fail_recovery)

    with pytest.raises(RuntimeError, match="synthetic chat recovery failure"):
        await rebuild_database_from_chat_files(
            data_root=tmp_path,
            db_path=db_path,
            owner_user_id="user-1",
            workspaces=[],
            confirmed=True,
        )

    assert db_path.read_bytes() == original_bytes
    assert not (tmp_path / ".cairnly.db.rebuild.tmp").exists()
    assert len(list(tmp_path.glob("cairnly.db.pre-rebuild-*.bak"))) == 1
