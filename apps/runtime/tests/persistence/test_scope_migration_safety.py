"""Scope transfer must preserve existing destination data and be retryable."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

import aiosqlite
import pytest
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.scope_migration import RuntimeScopeMigrator
from local_runtime.persistence.sql.models import ChatModel, ChatSegmentModel, WorkspaceModel
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from pydantic_ai.messages import ModelResponse, TextPart


async def seed(root: Path, chats: dict[str, str], *, user="user", workspace_root="/project"):
    engine = await create_engine(root / "cairnly.db")
    try:
        await init_tables(engine)
        async with create_session_factory(engine)() as session:
            session.add(WorkspaceModel(id="ws", workspace_root=workspace_root, client_context={}))
            await session.flush()
            for chat_id, body in chats.items():
                session.add(ChatModel(id=chat_id, user_id=user, workspace_id="ws", title=body))
                await session.flush()
                session.add(
                    ChatSegmentModel(
                        chat_id=chat_id,
                        seq=0,
                        path="segment-000.jsonl",
                        first_line_kind="user",
                        is_active=1,
                    )
                )
                folder = root / "workspaces/ws/chats" / chat_id
                folder.mkdir(parents=True)
                (folder / "segment-000.jsonl").write_text(body)
            await session.commit()
    finally:
        await engine.dispose()


@asynccontextmanager
async def connections(tmp_path):
    async with (
        aiosqlite.connect(tmp_path / "source/cairnly.db") as source,
        aiosqlite.connect(tmp_path / "target/cairnly.db") as target,
    ):
        source.row_factory = aiosqlite.Row
        await target.execute("PRAGMA foreign_keys=ON")
        yield (
            RuntimeScopeMigrator(
                source, source_data_dir=tmp_path / "source", target_data_dir=tmp_path / "target"
            ),
            target,
        )


def history(root, chat):
    return root / "workspaces/ws/chats" / chat / "segment-000.jsonl"


@pytest.mark.parametrize("fail_commit", [False, True])
async def test_repeated_migration_keeps_newer_target_and_unrelated_chats(tmp_path, fail_commit):
    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {"same": "old source", "new": "import me"})
    await seed(target, {"same": "newer target", "target-only": "keep unrelated"})
    async with connections(tmp_path) as (migrator, db):
        commit = db.commit
        if fail_commit:

            async def failed_commit():
                raise OSError("injected commit failure")

            db.commit = failed_commit
            with pytest.raises(OSError, match="injected"):
                await migrator.migrate_user(db, "user")
            # The migration owns rollback even if the connection stays alive.
            assert not db.in_transaction
            db.commit = commit
        result = await migrator.migrate_user(db, "user")
        rows = dict(await (await db.execute("SELECT id, title FROM chat")).fetchall())
        assert rows == {"same": "newer target", "target-only": "keep unrelated", "new": "import me"}
        assert history(target, "same").read_text() == "newer target"
        assert history(target, "target-only").read_text() == "keep unrelated"
        assert history(target, "new").read_text() == "import me"
        assert history(source, "same").read_text() == "old source"
        active = await (
            await db.execute("SELECT is_active FROM chat_segment WHERE chat_id='new'")
        ).fetchone()
        assert active == (1,)
        assert result["chats"] == 1


@pytest.mark.parametrize("conflict", ["owner", "workspace", "unindexed_file"])
async def test_scope_conflicts_preserve_both_roots(tmp_path, conflict):
    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {"same": "source bytes"})
    await seed(
        target,
        {} if conflict == "unindexed_file" else {"same": "target bytes"},
        user="different" if conflict == "owner" else "user",
        workspace_root="/other" if conflict == "workspace" else "/project",
    )
    if conflict == "unindexed_file":
        path = history(target, "same")
        path.parent.mkdir(parents=True)
        path.write_text("target bytes")
    async with connections(tmp_path) as (migrator, db):
        with pytest.raises(RuntimeError, match="conflict|ownership|workspace"):
            await migrator.migrate_user(db, "user")
        assert not db.in_transaction
        assert history(source, "same").read_text() == "source bytes"
        assert history(target, "same").read_text() == "target bytes"


async def test_new_chat_file_failure_rolls_back_rows_and_retry_imports_complete_data(
    tmp_path, monkeypatch
):
    from local_runtime.persistence import scope_migration

    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {"new": "source bytes"})
    await seed(target, {})
    original = scope_migration._copy_regular_file
    async with connections(tmp_path) as (migrator, db):
        with monkeypatch.context() as patch:

            def failed_copy(*_args):
                raise OSError("injected file failure")

            patch.setattr(scope_migration, "_copy_regular_file", failed_copy)
            with pytest.raises(OSError, match="injected"):
                await migrator.migrate_user(db, "user")
        assert not db.in_transaction
        assert await (await db.execute("SELECT id FROM chat")).fetchall() == []
        assert scope_migration._copy_regular_file is original
        await migrator.migrate_user(db, "user")
        assert history(target, "new").read_text() == "source bytes"


async def test_archiving_unindexed_prepared_chat_unblocks_divergent_retry_without_byte_loss(tmp_path):
    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {"new": "first turn"})
    await seed(target, {"target-only": "keep this"})
    async with connections(tmp_path) as (migrator, db):
        commit = db.commit

        async def failed_commit():
            raise OSError("injected commit failure")

        db.commit = failed_commit
        with pytest.raises(OSError, match="injected"):
            await migrator.migrate_user(db, "user")
        db.commit = commit
        history(source, "new").write_text("first turn\nlater turn")
        with pytest.raises(RuntimeError, match="conflict"):
            await migrator.migrate_user(db, "user")
        assert history(target, "new").read_text() == "first turn"
        assert await (await db.execute("SELECT id FROM chat WHERE id='new'")).fetchone() is None
        assert await (await db.execute("SELECT chat_id FROM chat_segment WHERE chat_id='new'")).fetchone() is None
        # The documented support procedure retains the entire unindexed chat
        # outside the recovery scan, under the target's exclusive storage lease.
        archive = target / "migration-repair-backup" / "new"
        archive.parent.mkdir()
        history(target, "new").parent.rename(archive)
        await migrator.migrate_user(db, "user")
        assert (archive / "segment-000.jsonl").read_text() == "first turn"
        assert history(target, "new").read_bytes() == history(source, "new").read_bytes()
        assert history(target, "target-only").read_text() == "keep this"


@pytest.mark.parametrize("pending_candidate", [False, True])
async def test_migrated_compaction_reopens_with_matching_agent_and_ui_history(tmp_path, pending_candidate):
    from local_runtime.persistence.chat.recovery import RecoveryWorkspace
    from local_runtime.persistence.files.segment_publication import prepare_segment
    from local_runtime.persistence.sql.rebuild import rebuild_database_from_chat_files

    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {})
    await seed(target, {})
    engine = await create_engine(source / "cairnly.db")
    try:
        factory = create_session_factory(engine)
        async with factory() as session:
            session.add(ChatModel(id="chat", user_id="user", workspace_id="ws"))
            await session.commit()
        store = MessageStore(data_root=source, sessionmaker=factory)
        await store.init_chat(workspace_id="ws", chat_id="chat")
        (source / "workspaces/ws/chats/chat/meta.json").write_text(
            '{"chat_id":"chat","workspace_id":"ws"}'
        )
        old_id = await store.append_user_turn(
            workspace_id="ws", chat_id="chat", content="earlier question",
        )
        carried_id = await store.append_user_turn(
            workspace_id="ws", chat_id="chat", content="current question",
        )
        await store.rotate_segment(
            workspace_id="ws", chat_id="chat", summary="earlier context",
            tokens_summarized=5, carry_message_id=carried_id,
        )
        if pending_candidate:
            folder = source / "workspaces/ws/chats/chat"
            candidate = folder / "segment-002.jsonl"
            prepare_segment(candidate)
            candidate.write_bytes((folder / "segment-001.jsonl").read_bytes())
        answer_ids = await store.append_model_messages(
            workspace_id="ws", chat_id="chat",
            messages=[ModelResponse(parts=[TextPart(content="answer")])],
        )
        expected_agent = await store.read_agent_history(workspace_id="ws", chat_id="chat")
        expected_ui = await store.read_ui_history(workspace_id="ws", chat_id="chat")
    finally:
        await engine.dispose()

    async with connections(tmp_path) as (migrator, db):
        await migrator.migrate_user(db, "user")

    await rebuild_database_from_chat_files(
        data_root=target, db_path=target / "cairnly.db", owner_user_id="user",
        workspaces=[RecoveryWorkspace(workspace_id="ws", workspace_root="/project")],
        confirmed=True,
    )

    engine = await create_engine(target / "cairnly.db")
    try:
        reopened = MessageStore(data_root=target, sessionmaker=create_session_factory(engine))
        agent = await reopened.read_agent_history(workspace_id="ws", chat_id="chat")
        # The synthetic summary receives a fresh timestamp on each read.
        assert agent[0].parts[0].content == expected_agent[0].parts[0].content
        assert agent[0].parts[1:] == expected_agent[0].parts[1:]
        assert agent[1:] == expected_agent[1:]
        ui = await reopened.read_ui_history(workspace_id="ws", chat_id="chat")
        assert ui == expected_ui
        assert [line["id"] for line in ui if line.get("kind") == "model_message"] == [
            old_id, carried_id, *answer_ids,
        ]
        # The summary and the carried question load as one request.
        assert len(expected_agent) == 2
        assert expected_agent[0].parts[-1].content == "current question"
        assert [(seg.seq, seg.is_active) for seg in await reopened.list_segments(chat_id="chat")] == [
            (0, 0), (1, 1),
        ]
    finally:
        await engine.dispose()
