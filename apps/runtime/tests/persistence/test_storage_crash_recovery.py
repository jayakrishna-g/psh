"""Kill real storage workers at publication boundaries and reopen their data."""

from __future__ import annotations

import asyncio
import subprocess
import sys

import pytest
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from local_runtime.runtime.ownership import StorageOwner

from tests.persistence.test_scope_migration_safety import connections, history, seed
from tests.runtime._deadlines import budget

CHILD = """
import asyncio, sys, time
from pathlib import Path
import aiosqlite
from sqlalchemy.ext.asyncio import AsyncSession
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.session import create_engine, create_session_factory
from local_runtime.persistence import scope_migration
from local_runtime.runtime.ownership import StorageOwner
root, operation, stage, message_id = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
def pause():
    (root / 'boundary').write_text(stage)
    while True:
        time.sleep(1)
async def compact():
    engine = await create_engine(root / 'cairnly.db')
    store = MessageStore(data_root=root, sessionmaker=create_session_factory(engine))
    original_write = store._replace_lines
    def write(path, rows):
        original_write(path, rows)
        if stage == 'prepared':
            pause()
    store._replace_lines = write
    original_commit = AsyncSession.commit
    async def commit(session):
        if stage == 'before_commit':
            pause()
        await original_commit(session)
        if stage == 'after_commit':
            pause()
    AsyncSession.commit = commit
    try:
        await store.rotate_segment(workspace_id='ws', chat_id='chat', summary='summary',
                                   tokens_summarized=5, carry_message_id=message_id)
    finally:
        await engine.dispose()
async def transfer():
    original_copy = scope_migration._copy_regular_file
    def copy(source, target):
        original_copy(source, target)
        if stage == 'prepared':
            pause()
    scope_migration._copy_regular_file = copy
    async with aiosqlite.connect(root / 'source/cairnly.db') as source, aiosqlite.connect(root / 'target/cairnly.db') as target:
        source.row_factory = aiosqlite.Row
        await target.execute('PRAGMA foreign_keys=ON')
        original_commit = target.commit
        async def commit():
            if stage == 'before_commit':
                pause()
            await original_commit()
            if stage == 'after_commit':
                pause()
        target.commit = commit
        migrator = scope_migration.RuntimeScopeMigrator(source, source_data_dir=root / 'source', target_data_dir=root / 'target')
        await migrator.migrate_user(target, 'user')
data_root = root if operation == 'compact' else root / 'target'
with StorageOwner(data_root=data_root, database=data_root / 'cairnly.db'):
    asyncio.run(compact() if operation == 'compact' else transfer())
"""


async def kill_at_boundary(root, operation, stage, message_id=""):
    with (root / "worker.log").open("w") as log:
        worker = subprocess.Popen(
            [sys.executable, "-c", CHILD, str(root), operation, stage, message_id],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            async with asyncio.timeout(budget(20)):
                while not (root / "boundary").exists():
                    assert worker.poll() is None, (root / "worker.log").read_text()
                    await asyncio.sleep(0.02)
            worker.kill()
            await asyncio.to_thread(worker.wait, timeout=5)
        finally:
            if worker.poll() is None:
                worker.kill()
            await asyncio.to_thread(worker.wait, timeout=5)


@pytest.mark.parametrize("stage", ["prepared", "before_commit", "after_commit"])
async def test_compaction_process_death_keeps_one_visible_prompt(tmp_path, stage):
    engine = await create_engine(tmp_path / "cairnly.db")
    try:
        await init_tables(engine)
        factory = create_session_factory(engine)
        async with factory() as session:
            session.add(WorkspaceModel(id="ws", workspace_root="/project", client_context={}))
            await session.flush()
            session.add(ChatModel(id="chat", user_id="user", workspace_id="ws"))
            await session.commit()
        store = MessageStore(data_root=tmp_path, sessionmaker=factory)
        await store.init_chat(workspace_id="ws", chat_id="chat")
        message_id = await store.append_user_turn(
            workspace_id="ws", chat_id="chat", content="preserve me"
        )
        original = segment_path(tmp_path, "ws", "chat", 0).read_bytes()
    finally:
        await engine.dispose()

    await kill_at_boundary(tmp_path, "compact", stage, message_id)
    with StorageOwner(data_root=tmp_path, database=tmp_path / "cairnly.db"):
        engine = await create_engine(tmp_path / "cairnly.db")
        try:
            restarted = MessageStore(
                data_root=tmp_path, sessionmaker=create_session_factory(engine)
            )
            assert segment_path(tmp_path, "ws", "chat", 0).read_bytes() == original
            assert await restarted.latest_segment_seq(chat_id="chat") == (
                1 if stage == "after_commit" else 0
            )
            ui = await restarted.read_ui_history(workspace_id="ws", chat_id="chat")
            assert len([line for line in ui if line.get("id") == message_id]) == 1
            agent = await restarted.read_agent_history(workspace_id="ws", chat_id="chat")
            prompts = [part.content for message in agent for part in message.parts]
            assert prompts[-1] == "preserve me"
            assert prompts.count("preserve me") == 1
            await restarted.rotate_segment(
                workspace_id="ws",
                chat_id="chat",
                summary="retry",
                tokens_summarized=5,
                carry_message_id=message_id,
            )
            ui = await restarted.read_ui_history(workspace_id="ws", chat_id="chat")
            assert len([line for line in ui if line.get("id") == message_id]) == 1
        finally:
            await engine.dispose()


@pytest.mark.parametrize("stage", ["prepared", "before_commit", "after_commit"])
async def test_scope_transfer_process_death_preserves_destination_and_retries(tmp_path, stage):
    source, target = tmp_path / "source", tmp_path / "target"
    await seed(source, {"same": "old source", "new": "import me"})
    await seed(target, {"same": "newer target", "target-only": "keep unrelated"})
    await kill_at_boundary(tmp_path, "transfer", stage)
    with StorageOwner(data_root=target, database=target / "cairnly.db"):
        async with connections(tmp_path) as (migrator, db):
            rows = dict(await (await db.execute("SELECT id, title FROM chat")).fetchall())
            assert rows["same"] == "newer target" and rows["target-only"] == "keep unrelated"
            assert ("new" in rows) == (stage == "after_commit")
            await migrator.migrate_user(db, "user")
            assert await (await db.execute("SELECT count(*) FROM chat")).fetchone() == (3,)
            assert history(target, "same").read_text() == "newer target"
            assert history(source, "same").read_text() == "old source"
            assert history(target, "new").read_text() == "import me"
            assert await (await db.execute("PRAGMA quick_check")).fetchone() == ("ok",)
