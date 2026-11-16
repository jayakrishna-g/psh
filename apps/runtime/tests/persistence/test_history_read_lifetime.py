"""A cancelled history reader must finish before another writer takes its lock."""

from __future__ import annotations

import asyncio
from threading import Event

import pytest
from local_runtime.persistence.chat import message_store_base as module
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel


@pytest.fixture
async def store(tmp_path, tmp_session_factory):
    async with tmp_session_factory() as session:
        session.add(WorkspaceModel(id="ws", workspace_root=str(tmp_path), client_context={}))
        await session.flush()
        session.add(ChatModel(id="chat", user_id="user", workspace_id="ws", title="History"))
        await session.commit()
    result = MessageStore(data_root=tmp_path / "data", sessionmaker=tmp_session_factory)
    await result.init_chat(workspace_id="ws", chat_id="chat")
    await result.append_user_turn(workspace_id="ws", chat_id="chat", content="saved history")
    return result


async def settle():
    for _ in range(10):
        await asyncio.sleep(0)


@pytest.mark.parametrize("read_fails", [False, True])
async def test_cancelled_history_read_keeps_lock_until_worker_finishes(store, monkeypatch, read_fails):
    entered, finished = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    original = module._iter_jsonl

    def held_read(path):
        loop.call_soon_threadsafe(entered.set)
        try:
            assert release.wait(5), "reader barrier timed out"
            if read_fails:
                raise ValueError("unreadable history")
            return original(path)
        finally:
            loop.call_soon_threadsafe(finished.set)

    monkeypatch.setattr(module, "_iter_jsonl", held_read)
    reading = asyncio.create_task(store.read_ui_history(workspace_id="ws", chat_id="chat"))
    writing = None
    try:
        await asyncio.wait_for(entered.wait(), 2)
        reading.cancel()
        await settle()
        reading.cancel()
        await settle()
        assert not reading.done(), "Cancellation returned with a live reader"
        assert store._lock_for("chat").locked(), "The file worker still needs the chat lock"
        writing = asyncio.create_task(store.append_user_turn(
            workspace_id="ws", chat_id="chat", content="next turn",
        ))
        await settle()
        assert not writing.done(), "A writer must not race a cancelled reader"
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(reading, 2)
        await asyncio.wait_for(writing, 2)
        assert finished.is_set()
        monkeypatch.setattr(module, "_iter_jsonl", original)
        history = await store.read_ui_history(workspace_id="ws", chat_id="chat")
        assert any("next turn" in str(record) for record in history)
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(reading, *([writing] if writing else []), return_exceptions=True), 5)
        await asyncio.wait_for(finished.wait(), 5)


async def test_cancelling_a_read_waiting_for_the_lock_never_starts_a_worker(store, monkeypatch):
    def unexpected_read(_path):
        raise AssertionError("Cancelled lock waiter started a file read")

    monkeypatch.setattr(module, "_iter_jsonl", unexpected_read)
    async with store._lock_for("chat"):
        task = asyncio.create_task(store.read_ui_history(workspace_id="ws", chat_id="chat"))
        await settle()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)


async def test_confined_history_matches_regular_compaction_projection(store):
    await store.rotate_segment(workspace_id="ws", chat_id="chat", summary="Saved work", tokens_summarized=42)
    await store.append_user_turn(workspace_id="ws", chat_id="chat", content="after compaction")
    regular = await store.read_ui_history(workspace_id="ws", chat_id="chat")
    confined = await store.read_ui_history(workspace_id="ws", chat_id="chat", confined=True)
    assert confined == regular
    assert any("after compaction" in str(record) for record in confined)


@pytest.mark.parametrize("content", [None, "not JSON", "{}"])
async def test_confined_pending_approval_preserves_absent_or_corrupt_behavior(store, content):
    from local_runtime.persistence.files.file_layout import chat_pending_path

    path = chat_pending_path(store._data_root, "ws", "chat")
    if content is not None:
        path.write_text(content)
    assert await store.read_pending_approval(workspace_id="ws", chat_id="chat", confined=True) is None


@pytest.mark.parametrize("source", ["history", "pending"])
async def test_confined_history_and_pending_reject_foreign_links(store, tmp_path, source):
    import os

    from local_runtime.persistence.files.confined_read import UnsafeReadError
    from local_runtime.persistence.files.file_layout import chat_pending_path

    foreign = tmp_path / "foreign.jsonl"
    foreign.write_text('{"secret":"foreign"}\n')
    if source == "history":
        [path] = await store.transcript_files(workspace_id="ws", chat_id="chat")
    else:
        path = chat_pending_path(store._data_root, "ws", "chat")
    path.unlink(missing_ok=True)
    try:
        path.symlink_to(foreign)
    except OSError as error:
        if os.name == "nt" and error.winerror == 1314:
            pytest.skip("Symlinks require Windows Developer Mode or privilege")
        raise
    method = store.read_ui_history if source == "history" else store.read_pending_approval
    with pytest.raises(UnsafeReadError):
        await method(workspace_id="ws", chat_id="chat", confined=True)
