"""Shared transcript search and Runtime-owned index maintenance."""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from local_runtime.chat.http_router import all_chats_router, router
from local_runtime.chat.sessions import SessionManager
from pydantic_ai.messages import ModelResponse, TextPart


async def set_coordinator(runtime, user_id, enabled):
    """The index follows this setting. Saved directly so no worker starts early."""
    value = await runtime.manager_thread.settings(user_id)
    value.enabled = enabled
    await runtime.manager_thread._save(user_id, value)


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    settings = runtime_settings.model_copy(update={"chat_index_refresh_interval_seconds": 0.03})
    manager = SessionManager(settings, tmp_db, session_factory=tmp_session_factory)
    await set_coordinator(manager, "test-user", True)
    yield manager
    await manager.close_all()


async def worker(runtime, root, *, title="API review", owner="test-user"):
    workspace = await runtime.workspace_store.upsert(str(root))
    chat = await runtime.chat_repository.create_chat(
        workspace_id=workspace.id, title=title, user_id=owner,
    )
    return workspace, chat


async def append(runtime, workspace, chat, content):
    await runtime.message_store.append_user_turn(
        workspace_id=workspace.id, chat_id=chat.chat_id, content=content,
    )


@pytest.mark.parametrize("chat_id, visible", [("managerXordinary", True), ("manager_reserved", False)])
async def test_discovery_uses_a_literal_manager_prefix(runtime, tmp_path, chat_id, visible):
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    chat = await runtime.store.create_chat(user_id="test-user", workspace_id=workspace.id, chat_id=chat_id)
    await runtime.message_store.init_chat(workspace_id=workspace.id, chat_id=chat_id)
    await append(runtime, workspace, chat, "opal-prefix-evidence")
    await runtime.manager_thread.context_index.refresh("test-user")
    found = await runtime.manager_thread.search_chats("test-user", "opal-prefix-evidence")
    assert (chat_id in {hit["chat_id"] for hit in found["matches"]}) is visible


def indexed_text(index):
    if not index.path.exists():
        return ""
    with closing(sqlite3.connect(index.path)) as connection:
        if not connection.execute("SELECT 1 FROM sqlite_master WHERE name='chunks'").fetchone():
            return ""
        return "\n".join(row[0] for row in connection.execute("SELECT body FROM chunks"))


async def eventually(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0.01)


async def test_background_index_recurs_while_coordinator_is_enabled_without_opening_it(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    index = runtime.manager_thread.context_index
    index.request_refresh("test-user")
    await eventually(lambda: "zebra migration" in indexed_text(index))
    await append(runtime, workspace, chat, "narwhal dependency")
    # No search or another refresh request: the scheduled pass must pick it up.
    await eventually(lambda: "narwhal dependency" in indexed_text(index))
    assert (await runtime.manager_thread.settings("test-user")).enabled
    assert all(not chat.chat_id.startswith("manager_") for chat in await runtime.store.list_chats("test-user"))


async def test_tool_results_stay_out_of_the_index_while_replies_and_calls_are_searchable(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "Why is CI red?")
    [reply_id] = await runtime.message_store.append_model_messages(
        workspace_id=workspace.id, chat_id=chat.chat_id,
        messages=[ModelResponse(parts=[TextPart("The zebra suite failed.")])],
    )
    await runtime.message_store.append_turn_meta(
        workspace_id=workspace.id, chat_id=chat.chat_id, mode="append", llm_id="test",
        committed_msg_id=reply_id, ui_meta={"content": "The zebra suite failed.", "content_parts": [
            {"type": "tool-call", "toolCallId": "call_1", "toolName": "execute",
             "args": {"command": "make narwhal"}, "order": 1},
            {"type": "tool-result", "toolCallId": "call_1", "result": {"stdout": "okapi traceback"}, "order": 2},
            {"type": "text", "text": "The zebra suite failed.", "order": 3},
        ]},
    )
    index = runtime.manager_thread.context_index
    await index.refresh("test-user")

    text = indexed_text(index)
    assert "zebra suite failed" in text and "make narwhal" in text
    assert "okapi" not in text
    assert (await index.search("test-user", "okapi"))["matches"] == []
    assert [match["message_id"] for match in (await index.search("test-user", "narwhal"))["matches"]] == [reply_id]
    # The Coordinator still reads the result itself.
    read = await runtime.manager_thread.read_chat("test-user", chat.chat_id)
    assert "okapi traceback" in read["messages"][-1]["details"]


@pytest.mark.parametrize("version", [3, 4], ids=["tool-results", "unconfined-reads"])
async def test_prior_index_formats_are_rebuilt(runtime, version):
    index = runtime.manager_thread.context_index
    index.path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(index.path)) as connection:
        connection.execute("CREATE TABLE chunks (id INTEGER PRIMARY KEY, body TEXT)")
        connection.execute("INSERT INTO chunks(body) VALUES ('okapi traceback')")
        connection.execute(f"PRAGMA user_version={version}")
        connection.commit()
    connection, _ = index._connect()
    connection.close()
    assert "okapi" not in indexed_text(index)


async def test_search_responds_while_background_transcript_read_is_blocked(runtime, tmp_path, monkeypatch):
    await runtime.manager_thread.configure("test-user", enabled=True)
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    index = runtime.manager_thread.context_index
    await index.refresh("test-user")
    await append(runtime, workspace, chat, "new dependency")
    entered, release = asyncio.Event(), asyncio.Event()
    read = runtime.message_store.read_ui_history

    async def slow_read(**kwargs):
        entered.set()
        await release.wait()
        return await read(**kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", slow_read)
    index.request_refresh("test-user")
    try:
        await asyncio.wait_for(entered.wait(), 1)
        result = await asyncio.wait_for(index.search("test-user", "zebra"), 0.25)
        assert result["matches"] == [], "A changed transcript cannot return a stale excerpt"
        assert result["coverage"]["pending_chats"] == 1
    finally:
        release.set()


async def test_disabled_coordinator_never_indexes_and_chat_search_matches_titles_only(runtime, tmp_path):
    await set_coordinator(runtime, "test-user", False)
    workspace, chat = await worker(runtime, tmp_path, title="API review")
    await append(runtime, workspace, chat, "Investigate uncommon zebra failures")
    index = runtime.manager_thread.context_index
    index.request_refresh("test-user")
    await asyncio.sleep(0.3)  # Ten scheduled passes.
    assert "uncommon zebra" not in indexed_text(index)
    assert await runtime.chat_repository.search_chats("uncommon zebra", workspace_id=workspace.id) == []
    assert await index.search_chat_page("test-user", "uncommon zebra") == ([], 0), "Nothing pending to poll for"
    found = await runtime.chat_repository.search_chats("API review", workspace_id=workspace.id)
    assert [row.chat_id for row in found] == [chat.chat_id]


@pytest.mark.parametrize("change", ["archive", "purge"])
async def test_title_search_hydration_drops_chats_archived_after_index_selection(runtime, tmp_path, monkeypatch, change):
    workspace, chat = await worker(runtime, tmp_path)
    select_page = runtime.chat_context_index.search_chat_page

    async def archive_after_selection(*args, **kwargs):
        page = await select_page(*args, **kwargs)
        await runtime.chat_repository.archive_chat(chat.chat_id)
        if change == "purge":
            await runtime.chat_repository.purge_chat(chat.chat_id)
        return page

    monkeypatch.setattr(runtime.chat_context_index, "search_chat_page", archive_after_selection)
    chats, _ = await runtime.chat_repository.search_chat_page("API review", workspace_id=workspace.id)
    assert chats == []


async def test_disabled_title_search_database_reads_do_not_grow_per_hit(runtime, tmp_path, tmp_session_factory, record_property):
    from sqlalchemy import event

    await set_coordinator(runtime, "test-user", False)
    workspace, _ = await worker(runtime, tmp_path, title="Batch title 0")
    for number in range(1, 16):
        await runtime.chat_repository.create_chat(workspace_id=workspace.id, title=f"Batch title {number}")
    reads = []

    def record(_conn, _cursor, statement, _parameters, _context, _many):
        if statement.lstrip().upper().startswith("SELECT"):
            reads.append(statement)

    engine = tmp_session_factory.kw["bind"].sync_engine
    event.listen(engine, "before_cursor_execute", record)
    try:
        one = await runtime.chat_repository.search_chats("Batch title", workspace_id=workspace.id, limit=1)
        one_reads = len(reads)
        reads.clear()
        many = await runtime.chat_repository.search_chats("Batch title", workspace_id=workspace.id, limit=16)
        record_property("single_hit_reads", one_reads)
        record_property("sixteen_hit_reads", len(reads))
        assert len(one) == 1 and len(many) == 16
        assert len(reads) <= one_reads + 2, "Search must batch validation/hydration rather than querying each hit"
    finally:
        event.remove(engine, "before_cursor_execute", record)


@pytest.mark.parametrize("query", ["needle", "x" * 301], ids=["coordinator-off", "long-query"])
async def test_title_search_reads_one_bounded_page_instead_of_the_whole_catalog(runtime, tmp_path, tmp_session_factory, query):
    """Palette search runs on every debounced keystroke, like the single
    ``LIKE ... LIMIT`` it replaced; it must not load every chat a user has."""
    from sqlalchemy import event

    if query == "needle":
        await set_coordinator(runtime, "test-user", False)
    workspace, _ = await worker(runtime, tmp_path, title=f"{query.upper()} 0")
    for number in range(1, 5):
        await runtime.chat_repository.create_chat(workspace_id=workspace.id, title=f"{query} {number}")
    for number in range(20):
        await runtime.chat_repository.create_chat(workspace_id=workspace.id, title=f"Haystack {number}")
    reads = []

    def record(_conn, _cursor, statement, _parameters, _context, _many):
        if "FROM chat JOIN workspace" in statement:
            reads.append(statement)

    engine = tmp_session_factory.kw["bind"].sync_engine
    event.listen(engine, "before_cursor_execute", record)
    try:
        found = await runtime.chat_repository.search_chats(query, workspace_id=workspace.id, limit=3)
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert len(found) == 3 and all(query in chat.title.casefold() for chat in found)
    assert reads and all("LIMIT" in statement and "LIKE" in statement for statement in reads)


@pytest.mark.parametrize("scope", ["workspace", "all"])
async def test_long_title_query_remains_usable_with_coordinator_disabled(runtime, tmp_path, scope):
    await set_coordinator(runtime, "test-user", False)
    query = "A release investigation " * 16
    workspace, chat = await worker(runtime, tmp_path, title=query)
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    app.include_router(all_chats_router)
    async with AsyncClient(transport=ASGITransport(app), base_url="http://runtime") as client:
        path = f"/api/workspaces/{workspace.id}/chats/search" if scope == "workspace" else "/api/chats/search"
        response = await client.get(path, params={"q": query})
    assert response.status_code == 200, response.text
    assert [item["chat_id"] for item in response.json()] == [chat.chat_id]


async def test_search_http_routes_share_owned_workspace_filtered_index(runtime, tmp_path):
    await runtime.manager_thread.configure("test-user", enabled=True)
    first, chat = await worker(runtime, tmp_path / "first")
    second, other = await worker(runtime, tmp_path / "second")
    _, foreign = await worker(runtime, tmp_path / "first", owner="another-user")
    for workspace, candidate in ((first, chat), (second, other), (first, foreign)):
        await append(runtime, workspace, candidate, "uncommon zebra")
    await runtime.manager_thread.context_index.refresh("test-user")
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    app.include_router(all_chats_router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        scoped = await client.get(f"/api/workspaces/{first.id}/chats/search", params={"q": "uncommon zebra"})
        assert scoped.status_code == 200
        assert [row["chat_id"] for row in scoped.json()] == [chat.chat_id]
        across = await client.get("/api/chats/search", params={"q": "uncommon zebra", "workspace_id": second.id})
        assert across.status_code == 200
        assert [row["chat_id"] for row in across.json()] == [other.chat_id]
        assert across.json()[0]["workspace_id"] == second.id


async def test_content_search_rechecks_index_revision_after_query(runtime, tmp_path, monkeypatch):
    from local_runtime.persistence.files.file_layout import segment_path

    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    index = runtime.manager_thread.context_index
    await index.refresh("test-user")
    search = index._matching_ids

    def changed_after_query(*args):
        hits = search(*args)
        segment_path(runtime.settings.resolved_data_dir, workspace.id, chat.chat_id, 0).write_text("")
        return hits

    monkeypatch.setattr(index, "_matching_ids", changed_after_query)
    assert await runtime.chat_repository.search_chats("zebra") == []


async def test_schedule_retries_after_transcript_read_failure(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    read = runtime.message_store.read_ui_history
    failed = asyncio.Event()

    async def fail_once(**kwargs):
        if not failed.is_set():
            failed.set()
            raise OSError("temporary transcript read failure")
        return await read(**kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", fail_once)
    index = runtime.manager_thread.context_index
    index.start()
    await asyncio.wait_for(failed.wait(), 1)
    await eventually(lambda: "zebra migration" in indexed_text(index))


async def test_shutdown_cancels_background_reads_and_cannot_restart_job(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    entered = asyncio.Event()

    async def blocked_read(**_kwargs):
        entered.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(runtime.message_store, "read_ui_history", blocked_read)
    index = runtime.manager_thread.context_index
    index.start()
    await asyncio.wait_for(entered.wait(), 1)
    await asyncio.wait_for(index.close(), 1)
    index.request_refresh("test-user")
    await asyncio.sleep(0.1)
    assert "zebra migration" not in indexed_text(index)


async def test_disabling_the_coordinator_stops_indexing_and_enabling_resumes_it(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    index = runtime.manager_thread.context_index
    await append(runtime, workspace, chat, "zebra migration")
    index.start()
    await eventually(lambda: "zebra migration" in indexed_text(index))
    await runtime.manager_thread.configure("test-user", enabled=False)
    await append(runtime, workspace, chat, "narwhal dependency")
    await asyncio.sleep(0.3)  # Ten scheduled passes.
    assert "narwhal dependency" not in indexed_text(index)
    assert await runtime.chat_repository.search_chats("zebra") == [], "Transcript search follows the setting"
    with pytest.raises(PermissionError, match="disabled"):
        await runtime.manager_thread.search_chats("test-user", "zebra")
    await runtime.manager_thread.configure("test-user", enabled=True)
    await eventually(lambda: "narwhal dependency" in indexed_text(index))
    assert [row.chat_id for row in await runtime.chat_repository.search_chats("narwhal")] == [chat.chat_id]


async def test_refresh_requests_during_ingestion_are_coalesced_without_losing_updates(runtime, tmp_path, monkeypatch):
    runtime.settings.chat_index_refresh_interval_seconds = 60
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    read = runtime.message_store.read_ui_history
    entered, release = asyncio.Event(), asyncio.Event()
    in_flight = 0

    async def gated_read(**kwargs):
        nonlocal in_flight
        in_flight += 1
        assert in_flight == 1, "Only one index ingestion can run at a time"
        try:
            if not entered.is_set():
                entered.set()
                await release.wait()
            return await read(**kwargs)
        finally:
            in_flight -= 1

    monkeypatch.setattr(runtime.message_store, "read_ui_history", gated_read)
    index = runtime.manager_thread.context_index
    index.start()
    await asyncio.wait_for(entered.wait(), 1)
    await append(runtime, workspace, chat, "narwhal dependency")
    for _ in range(8):
        index.request_refresh("test-user")
    release.set()
    await eventually(lambda: "narwhal dependency" in indexed_text(index))


async def test_scheduled_passes_skip_unchanged_transcripts(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    read = runtime.message_store.read_ui_history
    reads = []

    async def observed_read(**kwargs):
        reads.append(kwargs["chat_id"])
        return await read(**kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", observed_read)
    index = runtime.manager_thread.context_index
    index.start()
    await eventually(lambda: "zebra migration" in indexed_text(index))
    await asyncio.sleep(0.15)
    assert reads == [chat.chat_id]


async def test_background_job_switches_users_without_exposing_previous_owner(runtime, tmp_path):
    workspace, first = await worker(runtime, tmp_path)
    _, second = await worker(runtime, tmp_path, owner="another-user")
    await append(runtime, workspace, first, "first owner evidence")
    await append(runtime, workspace, second, "second owner evidence")
    await set_coordinator(runtime, "another-user", True)
    index = runtime.manager_thread.context_index
    index.start()
    await eventually(lambda: "first owner evidence" in indexed_text(index))
    assert "second owner evidence" not in indexed_text(index)
    runtime.settings.default_user_id = "another-user"
    await eventually(lambda: "second owner evidence" in indexed_text(index))
    result = await index.search("another-user", "evidence")
    assert {row["chat_id"] for row in result["matches"]} == {second.chat_id}
    with pytest.raises(PermissionError, match="different authenticated user"):
        await index.search("test-user", "evidence")


async def test_current_title_search_survives_cold_or_broken_index(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path, title="C++ migration")
    index = runtime.manager_thread.context_index
    index.path.parent.mkdir(parents=True, exist_ok=True)
    index.path.write_text("broken SQLite projection")
    assert [row.chat_id for row in await runtime.chat_repository.search_chats("C++", workspace_id=workspace.id)] == [chat.chat_id]
    assert [row.chat_id for row in await runtime.chat_repository.search_chats("++", workspace_id=workspace.id)] == [chat.chat_id]


async def test_cancelled_sqlite_io_preserves_cancellation_when_transaction_fails(runtime):
    from threading import Event

    entered, release = Event(), Event()

    def failed_transaction():
        entered.set()
        release.wait(2)
        raise sqlite3.DatabaseError("projection is unavailable")

    task = asyncio.create_task(runtime.manager_thread.context_index._io(failed_transaction))
    await asyncio.wait_for(asyncio.to_thread(entered.wait), 1)
    task.cancel()
    await asyncio.sleep(0)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task


async def test_repeated_cancellation_cannot_release_the_index_lock_before_io_finishes(runtime):
    from threading import Event

    entered, unlocked = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    index = runtime.manager_thread.context_index

    def transaction():
        loop.call_soon_threadsafe(entered.set)
        release.wait(2)

    async def write():
        async with index._lock:
            try:
                await index._io(transaction)
            finally:
                unlocked.set()

    task = asyncio.create_task(write())
    try:
        await asyncio.wait_for(entered.wait(), 1)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        # Let the cancellation callbacks settle, without releasing the writer.
        for _ in range(10):
            await asyncio.sleep(0)
        assert not unlocked.is_set(), "Pause plus shutdown must still drain the SQLite writer"
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task


async def test_unavailable_search_requests_background_retry(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await append(runtime, workspace, chat, "zebra migration")
    index = runtime.manager_thread.context_index
    catalog = index._catalog
    failed = False

    def fail_once(*args):
        nonlocal failed
        if not failed:
            failed = True
            raise OSError("temporarily unavailable index storage")
        return catalog(*args)

    monkeypatch.setattr(index, "_catalog", fail_once)
    result = await index.search("test-user", "zebra")
    assert result["coverage"]["backend"] == "unavailable"
    assert result["coverage"]["pending_chats"] == 1
    await eventually(lambda: "zebra migration" in indexed_text(index))
    assert (await index.search("test-user", "zebra"))["matches"]
