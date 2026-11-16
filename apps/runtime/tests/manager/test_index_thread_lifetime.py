"""Stopping indexing must join real transcript workers before releasing locks."""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing
from threading import Event

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager import index as index_module
from local_runtime.persistence.chat import message_store_base as store_module


@pytest.fixture
async def indexed_chat(tmp_db, tmp_session_factory, runtime_settings, tmp_path):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    config = await runtime.manager_thread.settings("test-user")
    config.enabled = True
    await runtime.manager_thread._save("test-user", config)
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id, title="Index lifetime")
    await runtime.message_store.append_user_turn(
        workspace_id=workspace.id, chat_id=chat.chat_id, content="before compaction",
    )
    await runtime.message_store.rotate_segment(
        workspace_id=workspace.id, chat_id=chat.chat_id, summary="saved work", tokens_summarized=42,
    )
    await runtime.message_store.append_user_turn(
        workspace_id=workspace.id, chat_id=chat.chat_id, content="after compaction",
    )
    yield runtime, workspace.id, chat.chat_id
    await runtime.close_all()


async def settle_cancellation():
    # Let Task.cancel and gather/shield callbacks run while the real thread is gated.
    for _ in range(10):
        await asyncio.sleep(0)


async def test_disable_waits_for_confined_revision_reads(indexed_chat, monkeypatch):
    runtime, _, _ = indexed_chat
    index = runtime.chat_context_index
    entered, finished = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    signature = index_module._signature

    def gated_signature(*args):
        loop.call_soon_threadsafe(entered.set)
        try:
            assert release.wait(5), "revision barrier timed out"
            return signature(*args)
        finally:
            loop.call_soon_threadsafe(finished.set)

    monkeypatch.setattr(index_module, "_signature", gated_signature)
    refresh = asyncio.create_task(index.refresh("test-user"))
    disabling = None
    try:
        await asyncio.wait_for(entered.wait(), 2)
        disabling = asyncio.create_task(index.configure("test-user", enabled=False))
        await settle_cancellation()
        assert not disabling.done(), "Disable returned before confined revision reads finished"
        release.set()
        await asyncio.wait_for(disabling, 2)
        assert finished.is_set()
        assert refresh.cancelled()
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(refresh, *([disabling] if disabling else []), return_exceptions=True), 5)


async def test_disable_and_shutdown_drain_reader_before_chat_lock_is_released(indexed_chat, monkeypatch):
    runtime, workspace_id, chat_id = indexed_chat
    index = runtime.chat_context_index
    entered, finished = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    read = store_module._iter_jsonl
    views = runtime.message_store._segment_views
    events = []

    def gated_read(path):
        events.append(path.name)
        lines = read(path)
        if path.name == "segment-000.jsonl":
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5), "reader barrier timed out"
        return lines

    def observed_views(*args):
        try:
            return views(*args)
        finally:
            loop.call_soon_threadsafe(finished.set)

    monkeypatch.setattr(store_module, "_iter_jsonl", gated_read)
    monkeypatch.setattr(runtime.message_store, "_segment_views", observed_views)
    tasks = []
    index.start()
    try:
        await asyncio.wait_for(entered.wait(), 2)
        refresh = next(iter(index._refreshes))

        async def disable():
            await index.configure("test-user", enabled=False)
            events.append("disabled")

        disabling = asyncio.create_task(disable())
        tasks.append(disabling)
        await settle_cancellation()
        closing_index = asyncio.create_task(index.close())
        tasks.append(closing_index)
        await settle_cancellation()
        refresh.cancel()  # A third cancellation must not abandon the drain.
        await settle_cancellation()

        assert runtime.message_store._lock_for(chat_id).locked(), "The reader still owns the chat lock"
        assert not disabling.done(), "Disable returned with a live transcript reader"
        assert not closing_index.done(), "Shutdown returned with a live transcript reader"
        append = asyncio.create_task(runtime.message_store.append_user_turn(
            workspace_id=workspace_id, chat_id=chat_id, content="concurrent append",
        ))
        tasks.append(append)
        await settle_cancellation()
        assert not append.done(), "A writer must not enter while the old read is still running"
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), 2)
        assert finished.is_set()
        assert events[:2] == ["segment-000.jsonl", "segment-001.jsonl"]
        assert events[-1] == "disabled", "No segment may open after disable returns"
        assert refresh.cancelled()
        with closing(sqlite3.connect(index.path)) as connection:
            assert connection.execute("SELECT count(*) FROM catalog").fetchone()[0] == 0
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)
        await asyncio.wait_for(index.close(), 5)
        if entered.is_set():
            await asyncio.wait_for(finished.wait(), 5)


@pytest.mark.parametrize("projection_fails", [False, True], ids=["success", "failure"])
async def test_repeated_cancellation_joins_projection_before_releasing_refresh_lock(
    indexed_chat, monkeypatch, projection_fails,
):
    runtime, _, _ = indexed_chat
    index = runtime.chat_context_index
    entered, finished = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    project = index_module.load_for_ui

    def gated_projection(*args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        try:
            assert release.wait(5), "projection barrier timed out"
            if projection_fails:
                raise ValueError("unreadable projection")
            return project(*args, **kwargs)
        finally:
            loop.call_soon_threadsafe(finished.set)

    monkeypatch.setattr(index_module, "load_for_ui", gated_projection)
    refresh = asyncio.create_task(index.refresh("test-user"))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        refresh.cancel()
        await settle_cancellation()
        refresh.cancel()
        await settle_cancellation()
        assert not refresh.done(), "Refresh must drain its projection under repeated cancellation"
        assert index._refresh_lock.locked(), "Another pass must not overlap the cancelled projection"
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(refresh, 2)
        assert finished.is_set()
        assert not index._refresh_lock.locked()
        with closing(sqlite3.connect(index.path)) as connection:
            assert connection.execute("SELECT count(*) FROM catalog").fetchone()[0] == 0
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(refresh, return_exceptions=True), 5)
        if entered.is_set():
            await asyncio.wait_for(finished.wait(), 5)


async def test_shutdown_can_cancel_a_reader_waiting_to_acquire_the_chat_lock(indexed_chat, monkeypatch):
    runtime, _, chat_id = indexed_chat
    index = runtime.chat_context_index
    entered = asyncio.Event()
    read = runtime.message_store.read_ui_history

    async def observed_read(**kwargs):
        entered.set()
        return await read(**kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", observed_read)
    async with runtime.message_store._lock_for(chat_id):
        index.start()
        await asyncio.wait_for(entered.wait(), 2)
        await asyncio.wait_for(index.close(), 2)
        assert not index._refresh_lock.locked()
