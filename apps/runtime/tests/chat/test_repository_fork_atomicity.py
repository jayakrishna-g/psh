"""Failure-safety coverage for the Chat/Scratchpad fork publication boundary."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from local_runtime.chat.repository import ChatRepository
from local_runtime.persistence.chat.chat_metadata import (
    ChatMetadataFileStore as ChatMetaStore,
)
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.settings import RuntimeSettings
from sqlalchemy import select
from cairnly_sdk.chat import ChatService


class _Auth:
    async def effective_identity(
        self,
        *,
        user_id: str | None,
        user_email: str | None,
    ) -> tuple[str, str | None]:
        return user_id or "user-1", user_email


class _Scratchpad:
    def __init__(self, *, error: BaseException | None = None) -> None:
        self.error = error
        self.calls: list[tuple[str, str, str, list[Any]]] = []

    async def prepare_fork_chat(
        self,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        refs: list[Any],
    ) -> None:
        self.calls.append((workspace_id, source_chat_id, target_chat_id, refs))
        if self.error is not None:
            raise self.error


def _repository(
    *,
    tmp_path: Path,
    session_factory: Any,
    scratchpad: _Scratchpad,
) -> tuple[ChatRepository, SqliteChatStore, MessageStore, WorkspaceStore]:
    chat_store = SqliteChatStore(session_factory)
    message_store = MessageStore(
        data_root=tmp_path / "data",
        sessionmaker=session_factory,
    )
    workspace_store = WorkspaceStore(session_factory)
    repository = ChatRepository(
        settings=RuntimeSettings(
            default_cwd=tmp_path,
            db_path=tmp_path / "runtime.db",
        ),
        store=chat_store,
        chat_service=ChatService(store=chat_store),
        message_store=message_store,
        chat_meta_store=ChatMetaStore(data_root=tmp_path / "data"),
        auth=_Auth(),
        gateway=object(),
        workspace_store=workspace_store,
        session_factory=session_factory,
        scratchpad=scratchpad,
    )
    return repository, chat_store, message_store, workspace_store


async def _chat_ids(session_factory: Any) -> set[str]:
    async with session_factory() as session:
        result = await session.execute(select(ChatModel.id))
        return {str(chat_id) for chat_id in result.scalars().all()}


@pytest.mark.asyncio
async def test_scratchpad_fork_failure_stays_invisible_across_restart_and_retry(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "runtime.db"
    engine = await create_engine(db_path)
    await init_tables(engine)
    session_factory = create_session_factory(engine)

    failing_scratchpad = _Scratchpad(error=RuntimeError("copy failed"))
    repository, _, message_store, workspace_store = _repository(
        tmp_path=tmp_path,
        session_factory=session_factory,
        scratchpad=failing_scratchpad,
    )
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    workspace = await workspace_store.upsert(str(workspace_root))
    source = await repository.create_chat(
        workspace_id=workspace.id,
        title="Source",
        user_id="user-1",
    )
    fork_point = await message_store.append_user_turn(
        workspace_id=workspace.id,
        chat_id=source.chat_id,
        content="Fork here",
    )

    with pytest.raises(RuntimeError, match="copy failed"):
        await repository.fork_chat(
            source.chat_id,
            fork_point,
            user_id="user-1",
        )

    assert len(failing_scratchpad.calls) == 1
    failed_target_id = failing_scratchpad.calls[0][2]
    assert await _chat_ids(session_factory) == {source.chat_id}
    assert await message_store.list_segments(chat_id=failed_target_id) == []
    assert segment_path(
        tmp_path / "data",
        workspace.id,
        failed_target_id,
        0,
    ).exists()

    # Rebuild every repository/store object over the same database and data
    # root.  The unreachable prepared files must not become a Chat on restart,
    # while a retry produces exactly one visible fork.
    await engine.dispose()
    restarted_engine = await create_engine(db_path)
    restarted_factory = create_session_factory(restarted_engine)
    healthy_scratchpad = _Scratchpad()
    restarted, restarted_store, restarted_messages, _ = _repository(
        tmp_path=tmp_path,
        session_factory=restarted_factory,
        scratchpad=healthy_scratchpad,
    )

    with pytest.raises(KeyError):
        await restarted_store.get_chat_by_id(failed_target_id)

    forked = await restarted.fork_chat(
        source.chat_id,
        fork_point,
        user_id="user-1",
    )

    assert forked.chat_id != failed_target_id
    assert await _chat_ids(restarted_factory) == {source.chat_id, forked.chat_id}
    forked_segments = await restarted_messages.list_segments(chat_id=forked.chat_id)
    assert [int(segment.seq) for segment in forked_segments] == [0]
    history = await restarted_messages.read_ui_history(
        workspace_id=workspace.id,
        chat_id=forked.chat_id,
    )
    assert [line.get("id") for line in history if line.get("kind") == "model_message"] == [
        fork_point
    ]

    await restarted_engine.dispose()


@pytest.mark.asyncio
async def test_invalid_fork_point_never_creates_a_target_chat(tmp_path: Path) -> None:
    engine = await create_engine(tmp_path / "runtime.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    scratchpad = _Scratchpad()
    repository, _, message_store, workspace_store = _repository(
        tmp_path=tmp_path,
        session_factory=session_factory,
        scratchpad=scratchpad,
    )
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    workspace = await workspace_store.upsert(str(workspace_root))
    source = await repository.create_chat(
        workspace_id=workspace.id,
        user_id="user-1",
    )
    await message_store.append_user_turn(
        workspace_id=workspace.id,
        chat_id=source.chat_id,
        content="Only message",
    )

    with pytest.raises(KeyError, match="not in source chat"):
        await repository.fork_chat(
            source.chat_id,
            "msg_missing",
            user_id="user-1",
        )

    assert await _chat_ids(session_factory) == {source.chat_id}
    assert scratchpad.calls == []
    await engine.dispose()


@pytest.mark.asyncio
async def test_a_fork_does_not_inherit_the_parent_goal(tmp_path: Path) -> None:
    """One goal belongs to one conversation.

    The goal lives in chat metadata, and a fork copies the parent's metadata
    wholesale, so without an explicit drop the fork opens showing a condition
    nobody set on it -- with the parent's round count and a token baseline
    measured against a chat it is not. Resuming that record would then start a
    loop toward someone else's condition.

    Everything else about the parent's metadata still has to come across, which
    is the other half of this test.
    """

    from local_runtime.chat.goal import GoalRecord, GoalStore
    from local_runtime.chat.goal.store import METADATA_KEY as GOAL_KEY

    engine = await create_engine(tmp_path / "runtime.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    repository, chat_store, message_store, workspace_store = _repository(
        tmp_path=tmp_path,
        session_factory=session_factory,
        scratchpad=_Scratchpad(),
    )
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    workspace = await workspace_store.upsert(str(workspace_root))
    source = await repository.create_chat(
        workspace_id=workspace.id, title="Source", user_id="user-1"
    )
    # Something unrelated in metadata, to prove the drop is surgical.
    await chat_store.update_chat(
        source.chat_id, "user-1", metadata_updates={"composer_preferences": {"mode": "auto"}}
    )
    goals = GoalStore(chat_store)
    await goals.put(
        source.chat_id,
        GoalRecord.create("the tests pass", max_rounds=24, tokens_at_start=90_000),
        expect_revision=None,
    )
    assert await goals.get(source.chat_id) is not None

    fork_point = await message_store.append_user_turn(
        workspace_id=workspace.id, chat_id=source.chat_id, content="Fork here"
    )
    fork = await repository.fork_chat(source.chat_id, fork_point, user_id="user-1")

    assert await goals.get(fork.chat_id) is None, "the fork must not inherit the goal"
    assert GOAL_KEY not in (fork.metadata or {})
    # The parent keeps its own goal, and the fork keeps everything else.
    assert await goals.get(source.chat_id) is not None
    assert (fork.metadata or {}).get("composer_preferences") == {"mode": "auto"}
    assert (fork.metadata or {}).get("forked_from_id") == source.chat_id
