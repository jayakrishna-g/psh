"""Opt-in recovery of file-backed chats missing from the SQLite index."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from local_runtime.persistence.chat.recovery import (
    ChatHistoryRecovery,
    RecoveryWorkspace,
)
from local_runtime.persistence.sql.engine import init_db
from local_runtime.persistence.sql.models import (
    ChatModel,
    ChatSegmentModel,
    WorkspaceModel,
)
from sqlalchemy import select


async def _recovery(tmp_path: Path) -> tuple[ChatHistoryRecovery, object, object, Path]:
    db_path = tmp_path / "cairnly.db"
    engine, session_factory = await init_db(db_path, dev_mode=True)
    async with session_factory() as session:
        session.add(
            WorkspaceModel(
                id="ws-1",
                workspace_root="/tmp/ws-1",
                client_context={"host_client": "desktop"},
            )
        )
        await session.commit()
    recovery = ChatHistoryRecovery(
        data_root=tmp_path,
        db_path=db_path,
        session_factory=session_factory,
    )
    return recovery, engine, session_factory, db_path


@pytest.mark.parametrize("commit_ack_lost", [False, True])
async def test_rebuild_after_failed_compaction_keeps_later_turns(tmp_path, monkeypatch, commit_ack_lost):
    from local_runtime.persistence.chat.message_store import MessageStore
    from local_runtime.persistence.files.file_layout import chat_dir
    from sqlalchemy.ext.asyncio import AsyncSession

    recovery, engine, sessions, db_path = await _recovery(tmp_path)
    try:
        async with sessions() as session:
            session.add(ChatModel(id="chat-crash", user_id="user-1", workspace_id="ws-1", title="Crash"))
            await session.commit()
        store = MessageStore(data_root=tmp_path, sessionmaker=sessions)
        await store.init_chat(workspace_id="ws-1", chat_id="chat-crash")
        folder = chat_dir(tmp_path, "ws-1", "chat-crash")
        (folder / "meta.json").write_text(json.dumps({"chat_id": "chat-crash", "workspace_id": "ws-1"}))
        await store.append_user_turn(workspace_id="ws-1", chat_id="chat-crash", content="before compaction")
        original_commit = AsyncSession.commit

        async def fail_commit(session):
            if commit_ack_lost:
                await original_commit(session)
            raise OSError("injected compaction commit failure")

        with monkeypatch.context() as patch:
            patch.setattr(AsyncSession, "commit", fail_commit)
            with pytest.raises(OSError, match="injected"):
                await store.rotate_segment(workspace_id="ws-1", chat_id="chat-crash", summary="old summary", tokens_summarized=5)
        restarted = MessageStore(data_root=tmp_path, sessionmaker=sessions)
        await restarted.append_user_turn(workspace_id="ws-1", chat_id="chat-crash", content="after crash, do not hide")

        rebuilt_engine, rebuilt_sessions = await init_db(tmp_path / "rebuilt.db", dev_mode=True)
        try:
            rebuilt = ChatHistoryRecovery(data_root=tmp_path, db_path=tmp_path / "rebuilt.db", session_factory=rebuilt_sessions)
            result = await rebuilt.recover(user_id="user-1", workspaces=[RecoveryWorkspace(workspace_id="ws-1", workspace_root="/tmp/ws-1", client_context={})])
            assert result.recovered_chat_count == 1
            rebuilt_store = MessageStore(data_root=tmp_path, sessionmaker=rebuilt_sessions)
            history = await rebuilt_store.read_agent_history(workspace_id="ws-1", chat_id="chat-crash")
            prompts = [part.content for message in history for part in message.parts]
            assert prompts[-1] == "after crash, do not hide"
            assert prompts.count("after crash, do not hide") == 1
        finally:
            await rebuilt_engine.dispose()
    finally:
        await engine.dispose()


def _write_file_chat(
    root: Path,
    *,
    workspace_id: str = "ws-1",
    chat_id: str = "chat-file",
    prompt: str = "Recover this conversation",
    malformed_tail: bool = False,
) -> None:
    folder = root / "workspaces" / workspace_id / "chats" / chat_id
    folder.mkdir(parents=True)
    (folder / "meta.json").write_text(
        json.dumps(
            {
                "chat_id": chat_id,
                "workspace_id": workspace_id,
                "created_at": "2026-08-01T01:02:03+00:00",
                "updated_at": "2026-08-02T01:02:03+00:00",
                "model_history": [
                    {
                        "llm_id": "marketplace/model-a",
                        "harness_mode": "edit",
                        "since_ts": "2026-08-01T01:02:03+00:00",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    first_segment = {
        "kind": "model_message",
        "id": "msg-user",
        "ts": "2026-08-01T01:02:04+00:00",
        "payload": {
            "kind": "request",
            "parts": [{"part_kind": "user-prompt", "content": prompt}],
        },
    }
    (folder / "segment-000.jsonl").write_text(
        json.dumps(first_segment) + "\n",
        encoding="utf-8",
    )
    second = folder / "segment-001.jsonl"
    second.write_text(
        json.dumps(
            {
                "kind": "compaction",
                "id": "cmp-1",
                "ts": "2026-08-02T01:02:03+00:00",
                "summary": "Earlier conversation",
                "previous_segment": "segment-000.jsonl",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    if malformed_tail:
        with second.open("a", encoding="utf-8") as handle:
            handle.write('{"kind":"model_message"')


@pytest.mark.asyncio
async def test_status_compares_exact_identities_not_only_counts(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, chat_id="chat-file")

    async with session_factory() as session:
        session.add(
            ChatModel(
                id="chat-db-only",
                user_id="user-1",
                workspace_id="ws-1",
                title="Database only",
            )
        )
        session.add_all(
            [
                ChatSegmentModel(
                    chat_id="chat-db-only",
                    seq=0,
                    path="segment-000.jsonl",
                    first_line_kind="turn_meta",
                    context_info={},
                    is_active=0,
                ),
                ChatSegmentModel(
                    chat_id="chat-db-only",
                    seq=1,
                    path="segment-001.jsonl",
                    first_line_kind="compaction",
                    context_info={},
                    is_active=1,
                ),
            ]
        )
        await session.commit()

    status = await recovery.status()

    assert status.filesystem_chat_count == status.database_chat_count == 1
    assert status.filesystem_segment_count == status.database_segment_count == 2
    assert status.in_sync is False
    assert status.missing_chat_count == 1
    assert status.database_only_chat_count == 1
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_backfills_chat_and_segment_indexes_after_backup(tmp_path: Path) -> None:
    recovery, engine, session_factory, db_path = await _recovery(tmp_path)
    _write_file_chat(tmp_path)

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 1
    assert result.recovered_segment_count == 2
    assert result.skipped_chat_count == 0
    assert result.backup_created is True
    assert result.status.in_sync is True
    assert list(db_path.parent.glob("cairnly.db.pre-chat-recovery-*.bak"))

    async with session_factory() as session:
        chat = (
            await session.execute(select(ChatModel).where(ChatModel.id == "chat-file"))
        ).scalar_one()
        segments = list(
            (
                await session.execute(
                    select(ChatSegmentModel)
                    .where(ChatSegmentModel.chat_id == "chat-file")
                    .order_by(ChatSegmentModel.seq)
                )
            ).scalars()
        )

    assert chat.user_id == "user-1"
    assert chat.workspace_id == "ws-1"
    assert chat.title == "Recover this conversation"
    assert chat.created_at == "2026-08-01T01:02:03+00:00"
    assert chat.updated_at == "2026-08-02T01:02:03+00:00"
    assert chat.metadata_["composer_preferences"]["llm_id"] == "marketplace/model-a"
    assert chat.metadata_["composer_preferences"]["mode"] == "edit"
    assert [(segment.seq, segment.path, segment.is_active) for segment in segments] == [
        (0, "segment-000.jsonl", 0),
        (1, "segment-001.jsonl", 1),
    ]
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_accepts_one_partial_crash_tail(tmp_path: Path) -> None:
    recovery, engine, _, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, malformed_tail=True)

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 1
    assert result.skipped_chat_count == 0
    await engine.dispose()


@pytest.mark.parametrize("tail", [b'{"kind":"model_message"', b'{"kind":"model_message","text":"\xe4\xbd'])
async def test_recover_after_append_repairs_a_torn_tail(tmp_path: Path, tail: bytes) -> None:
    from local_runtime.persistence.files.jsonl import append_jsonl_dicts

    recovery, engine, _, _ = await _recovery(tmp_path)
    try:
        _write_file_chat(tmp_path)
        segment = tmp_path / "workspaces/ws-1/chats/chat-file/segment-001.jsonl"
        with segment.open("ab") as output:
            output.write(tail)
        append_jsonl_dicts(segment, [{
            "kind": "model_message", "id": "after-crash",
            "payload": {"kind": "request", "parts": [{"part_kind": "user-prompt", "content": "Continue"}]},
        }])
        result = await recovery.recover(user_id="user-1")
        assert result.recovered_chat_count == 1
        assert result.skipped_chat_count == 0
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_recover_rejects_partial_tail_in_an_older_segment(tmp_path: Path) -> None:
    recovery, engine, _, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path)
    segment = tmp_path / "workspaces" / "ws-1" / "chats" / "chat-file" / "segment-000.jsonl"
    segment.write_text('{"kind":"model_message"', encoding="utf-8")

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 0
    assert result.skipped_chat_count == 1
    assert result.skipped_chats[0].reason == "invalid_segment"
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_missing_newest_segment_moves_active_index(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path)
    async with session_factory() as session:
        session.add(
            ChatModel(
                id="chat-file",
                user_id="user-1",
                workspace_id="ws-1",
                title="Existing chat",
            )
        )
        session.add(
            ChatSegmentModel(
                chat_id="chat-file",
                seq=0,
                path="segment-000.jsonl",
                first_line_kind="model_message",
                context_info={},
                is_active=1,
            )
        )
        await session.commit()

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 0
    assert result.recovered_segment_count == 1
    assert result.status.in_sync is True
    async with session_factory() as session:
        segments = list(
            (
                await session.execute(
                    select(ChatSegmentModel)
                    .where(ChatSegmentModel.chat_id == "chat-file")
                    .order_by(ChatSegmentModel.seq)
                )
            ).scalars()
        )
    assert [(segment.seq, segment.is_active) for segment in segments] == [(0, 0), (1, 1)]
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_skips_malformed_complete_jsonl_without_partial_writes(
    tmp_path: Path,
) -> None:
    recovery, engine, session_factory, db_path = await _recovery(tmp_path)
    _write_file_chat(tmp_path)
    segment = tmp_path / "workspaces" / "ws-1" / "chats" / "chat-file" / "segment-001.jsonl"
    segment.write_text("not-json\n", encoding="utf-8")

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 0
    assert result.recovered_segment_count == 0
    assert result.skipped_chat_count == 1
    assert result.skipped_chats[0].chat_id == "chat-file"
    assert result.skipped_chats[0].reason == "invalid_segment"
    assert result.backup_created is False
    assert not list(db_path.parent.glob("cairnly.db.pre-chat-recovery-*.bak"))
    async with session_factory() as session:
        assert (
            await session.execute(select(ChatModel).where(ChatModel.id == "chat-file"))
        ).scalar_one_or_none() is None
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_skips_chats_for_unregistered_workspaces(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, workspace_id="ws-missing")

    result = await recovery.recover(user_id="user-1")

    assert result.recovered_chat_count == 0
    assert result.skipped_chat_count == 1
    assert result.skipped_chats[0].reason == "workspace_not_registered"
    async with session_factory() as session:
        assert (
            await session.execute(select(ChatModel).where(ChatModel.id == "chat-file"))
        ).scalar_one_or_none() is None
    await engine.dispose()


@pytest.mark.asyncio
async def test_status_scopes_files_to_desktop_known_workspaces(tmp_path: Path) -> None:
    recovery, engine, _, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, workspace_id="ws-known", chat_id="chat-known")
    _write_file_chat(tmp_path, workspace_id="ws-stale", chat_id="chat-stale")

    status = await recovery.status(
        workspaces=[
            RecoveryWorkspace(
                workspace_id="ws-known",
                workspace_root="/tmp/known",
                workspace_key="local://known",
            )
        ]
    )

    assert status.filesystem_chat_count == 1
    assert status.missing_chat_count == 1
    assert status.unregistered_workspace_chat_count == 0
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_registers_desktop_known_workspace_in_same_batch(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, workspace_id="ws-restored")

    result = await recovery.recover(
        user_id="user-1",
        workspaces=[
            RecoveryWorkspace(
                workspace_id="ws-restored",
                workspace_root="/tmp/restored-project",
                workspace_key="local://restored-project",
            )
        ],
    )

    assert result.recovered_workspace_count == 1
    assert result.recovered_chat_count == 1
    assert result.status.in_sync is True
    async with session_factory() as session:
        workspace = await session.get(WorkspaceModel, "ws-restored")
        assert workspace is not None
        assert workspace.workspace_root == str(Path("/tmp/restored-project").resolve())
        assert workspace.workspace_key == "local://restored-project"
        chat = await session.get(ChatModel, "chat-file")
        assert chat is not None
        assert chat.workspace_id == "ws-restored"
        assert chat.extra["client_context"]["host_client"] == "desktop"
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_skips_saved_workspace_identity_mismatch(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path)

    result = await recovery.recover(
        user_id="user-1",
        workspaces=[
            RecoveryWorkspace(
                workspace_id="ws-1",
                workspace_root="/tmp/different-root",
                workspace_key=None,
            )
        ],
    )

    assert result.recovered_chat_count == 0
    assert result.skipped_chat_count == 1
    assert result.skipped_chats[0].reason == "workspace_identity_mismatch"
    async with session_factory() as session:
        assert await session.get(ChatModel, "chat-file") is None
    await engine.dispose()


@pytest.mark.asyncio
async def test_recover_skips_workspace_identity_registered_under_another_id(
    tmp_path: Path,
) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path, workspace_id="ws-restored")

    result = await recovery.recover(
        user_id="user-1",
        workspaces=[
            RecoveryWorkspace(
                workspace_id="ws-restored",
                workspace_root="/tmp/ws-1",
                workspace_key=None,
            )
        ],
    )

    assert result.recovered_workspace_count == 0
    assert result.recovered_chat_count == 0
    assert result.skipped_chat_count == 1
    assert result.skipped_chats[0].reason == "workspace_identity_conflict"
    async with session_factory() as session:
        assert await session.get(WorkspaceModel, "ws-restored") is None
        assert await session.get(ChatModel, "chat-file") is None
    await engine.dispose()


@pytest.mark.asyncio
async def test_status_ignores_file_remnants_for_archived_chats(tmp_path: Path) -> None:
    recovery, engine, session_factory, _ = await _recovery(tmp_path)
    _write_file_chat(tmp_path)
    async with session_factory() as session:
        session.add(
            ChatModel(
                id="chat-file",
                user_id="user-1",
                workspace_id="ws-1",
                title="Archived chat",
                status="archived",
            )
        )
        await session.commit()

    status = await recovery.status()
    result = await recovery.recover(user_id="user-1")

    assert status.in_sync is True
    assert status.filesystem_chat_count == 0
    assert result.recovered_chat_count == 0
    assert result.skipped_chat_count == 0
    await engine.dispose()
