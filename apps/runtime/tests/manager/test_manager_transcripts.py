"""Scoped shared transcript retrieval for Coordinator and owned worker chats."""

from __future__ import annotations

import asyncio
import os
import re
import sys
import threading
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.harness.capabilities.transcript import search as shared
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel
from sqlalchemy import update

USER = "test-user"
TOOL_OUTPUT = 'okapi traceback in C:\\Users\\dev\\"quoted" 构建失败'


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.manager_thread.configure(USER, enabled=True)
    await manager.manager_thread.ensure_session(USER, llm_id="test-model")
    yield manager
    await manager.close_all()


async def worker(runtime, root: Path, *, owner=USER, tool_output=TOOL_OUTPUT, tool_name="execute", internal=False):
    from pydantic_ai.messages import (
        ModelRequest,
        ModelResponse,
        TextPart,
        ToolCallPart,
        ToolReturnPart,
    )

    workspace = await runtime.workspace_store.upsert(str(root), workspace_key="cairnly-internal:fixture" if internal else None)
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id, title="API review", user_id=owner)
    store = runtime.message_store
    await store.append_user_turn(workspace_id=workspace.id, chat_id=chat.chat_id, content="Why is CI red?")
    *_, reply_id = await store.append_model_messages(
        workspace_id=workspace.id, chat_id=chat.chat_id,
        messages=[
            ModelResponse(parts=[ToolCallPart(tool_name, {"command": "make narwhal"}, "call_1")]),
            ModelRequest(parts=[ToolReturnPart(tool_name, tool_output, "call_1")]),
            ModelResponse(parts=[TextPart("The zebra suite failed.")]),
        ],
    )
    await store.append_turn_meta(
        workspace_id=workspace.id, chat_id=chat.chat_id, mode="append", llm_id="test",
        committed_msg_id=reply_id, ui_meta={"content": "The zebra suite failed.", "content_parts": [
            {"type": "tool-call", "toolCallId": "call_1", "toolName": tool_name,
             "args": {"command": "make narwhal"}, "order": 1},
            {"type": "tool-result", "toolCallId": "call_1", "result": tool_output, "order": 2},
            {"type": "text", "text": "The zebra suite failed.", "order": 3},
        ]},
    )
    return workspace, chat


def first_ref(text: str) -> str:
    found = re.search(r"^\[(\d+:\d+:\d+:\d+)\]", text, re.M)
    assert found, text
    return found[1]


async def test_discovery_keeps_paths_and_shared_search_recovers_decoded_evidence(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    service = runtime.manager_thread
    await service.context_index.refresh(USER)
    expected = [str(segment_path(runtime.settings.resolved_data_dir, workspace.id, chat.chat_id, 0))]
    [hit] = (await service.search_chats(USER, "narwhal"))["matches"]
    assert hit["transcript_paths"] == expected
    assert (await service.read_chat(USER, chat.chat_id))["transcript_paths"] == expected
    assert (await service.search_chats(USER, "okapi"))["matches"] == [], "The index leaves tool results out"
    for query in ("OKAPI", 'C:\\Users\\dev\\"quoted"', "构建失败"):
        found = await service.search_transcript(USER, query, chat_id=chat.chat_id)
        assert "tool result: execute" in found
        result = await service.read_transcript(USER, first_ref(found), chat_id=chat.chat_id)
        assert TOOL_OUTPUT in result
        assert chat.chat_id in result and f"cairnly://workspace/{workspace.id}/chat/{chat.chat_id}" in result
    assert "No matches" in await service.search_transcript(USER, "part_kind", chat_id=chat.chat_id)


async def test_scope_and_refetchable_results_use_the_shared_policy(runtime, tmp_path):
    _, chat = await worker(runtime, tmp_path / "command")
    service = runtime.manager_thread
    assert "No matches" in await service.search_transcript(USER, "okapi", chat_id=chat.chat_id, scope="conversation")
    _, file_chat = await worker(runtime, tmp_path / "file", tool_name="read_file")
    assert "No matches" in await service.search_transcript(USER, "okapi", chat_id=file_chat.chat_id)
    assert "tool call: read_file" in await service.search_transcript(USER, "narwhal", chat_id=file_chat.chat_id)
    assert "match" in await service.search_transcript(USER, r"okapi.*构建失败", chat_id=chat.chat_id, regex=True)


async def test_cancelling_history_search_joins_its_worker(runtime, tmp_path, monkeypatch):
    _, chat = await worker(runtime, tmp_path)
    entered, finished, release = threading.Event(), threading.Event(), threading.Event()

    def held_search(*args, _work=None, **kwargs):
        entered.set()
        try:
            while not release.wait(0.01):
                if _work is not None:
                    _work.check()
        finally:
            finished.set()
        return "No matches"

    monkeypatch.setattr(shared, "search", held_search)
    call = asyncio.create_task(runtime.manager_thread.search_transcript(USER, "okapi", chat_id=chat.chat_id))
    try:
        assert await asyncio.to_thread(entered.wait, 10)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(call, 5)
        assert finished.is_set(), "Cancelled retrieval left its search worker running"
    finally:
        release.set()
        await asyncio.gather(call, return_exceptions=True)
        await asyncio.to_thread(finished.wait, 5)


async def test_compaction_keeps_old_messages_and_reads_are_paged(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path, tool_output="okapi " * 6000)
    store, service = runtime.message_store, runtime.manager_thread
    await store.rotate_segment(workspace_id=workspace.id, chat_id=chat.chat_id, summary="CI needs attention", tokens_summarized=42)
    await store.append_user_turn(workspace_id=workspace.id, chat_id=chat.chat_id, content="What happened next?")
    found = await service.search_transcript(USER, "okapi", chat_id=chat.chat_id)
    ref = first_ref(found)
    assert ref.startswith("0:")
    page = await service.read_transcript(USER, ref, chat_id=chat.chat_id, chars=8000)
    next_ref = re.search(r"More follows: \[(\d+:\d+:\d+:\d+)\]", page)
    assert next_ref and next_ref[1].endswith(":8000")
    assert len(page) < 9000
    second = await service.read_transcript(USER, next_ref[1], chat_id=chat.chat_id, chars=8000)
    assert "characters 8000-16000" in second
    assert "compaction summary" in await service.search_transcript(USER, "CI needs attention", chat_id=chat.chat_id)


@pytest.mark.parametrize("case", ["foreign", "other_manager", "internal", "archived_chat", "archived_workspace", "disabled"])
async def test_history_refuses_unreadable_targets(runtime, tmp_path, case):
    service = runtime.manager_thread
    workspace, chat = await worker(runtime, tmp_path, owner="someone-else" if case == "foreign" else USER, internal=case == "internal")
    target = service.chat_id("someone-else") if case == "other_manager" else chat.chat_id
    if case == "archived_chat":
        await runtime.chat_repository.archive_chat(chat.chat_id, user_id=USER)
    elif case == "archived_workspace":
        await service.archive_workspace(USER, workspace.id)
    elif case == "disabled":
        await service.configure(USER, enabled=False)
    with pytest.raises(PermissionError):
        await service.search_transcript(USER, "okapi", chat_id=target)
    with pytest.raises(PermissionError):
        await service.read_transcript(USER, "0:1:0:0", chat_id=target)


async def test_default_and_explicit_self_history_validate_the_manager_identity(runtime, tmp_path):
    service = runtime.manager_thread
    own = service.chat_id(USER)
    _, workspace_id = await runtime.store.get_chat_ownership(own)
    await runtime.message_store.append_user_turn(workspace_id=workspace_id, chat_id=own, content="Remember the opal endpoint")
    implicit = await service.search_transcript(USER, "opal")
    explicit = await service.search_transcript(USER, "opal", chat_id=own)
    assert implicit == explicit
    assert "opal endpoint" in await service.read_transcript(USER, first_ref(implicit))
    async with runtime.session_factory() as session:
        await session.execute(update(ChatModel).where(ChatModel.id == own).values(status="archived"))
        await session.commit()
    with pytest.raises(PermissionError):
        await service.search_transcript(USER, "opal")
    with pytest.raises(PermissionError):
        await service.read_transcript(USER, first_ref(implicit), chat_id=own)


@pytest.mark.parametrize("operation", ["search", "read"])
@pytest.mark.parametrize("revoke", ["chat", "workspace", "disable", "owner", "identity"])
async def test_access_is_rechecked_after_the_threaded_read(runtime, tmp_path, monkeypatch, operation, revoke):
    workspace, chat = await worker(runtime, tmp_path)
    service = runtime.manager_thread
    ref = first_ref(await service.search_transcript(USER, "okapi", chat_id=chat.chat_id))
    original = getattr(shared, operation)
    started, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()

    def held(*args, **kwargs):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(10), "The test did not release the transcript reader"
        return original(*args, **kwargs)

    monkeypatch.setattr(shared, operation, held)
    call = service.search_transcript(USER, "okapi", chat_id=chat.chat_id) if operation == "search" else service.read_transcript(USER, ref, chat_id=chat.chat_id)
    task = asyncio.create_task(call)
    try:
        await asyncio.wait_for(started.wait(), 5)
        if revoke == "chat":
            await runtime.chat_repository.archive_chat(chat.chat_id, user_id=USER)
        elif revoke == "workspace":
            await service.archive_workspace(USER, workspace.id)
        elif revoke == "disable":
            await service.configure(USER, enabled=False)
        elif revoke == "identity":
            monkeypatch.setattr(runtime.auth, "effective_identity", AsyncMock(return_value=("someone-else", None)))
        else:
            async with runtime.session_factory() as session:
                await session.execute(update(ChatModel).where(ChatModel.id == chat.chat_id).values(user_id="someone-else"))
                await session.commit()
        release.set()
        with pytest.raises(PermissionError):
            await task
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
@pytest.mark.parametrize("destination", ["outside", "foreign", "unlisted"])
@pytest.mark.parametrize("own", [False, True])
async def test_symlinks_cannot_widen_the_listed_history(runtime, tmp_path, destination, own):
    workspace, chat = await worker(runtime, tmp_path / "worker")
    service = runtime.manager_thread
    if own:
        target = service.chat_id(USER)
        _, workspace_id = await runtime.store.get_chat_ownership(target)
        await runtime.message_store.append_user_turn(workspace_id=workspace_id, chat_id=target, content="okapi")
    else:
        target, workspace_id = chat.chat_id, workspace.id
    [path] = await runtime.message_store.transcript_files(workspace_id=workspace_id, chat_id=target)
    if destination == "foreign":
        foreign_workspace, foreign_chat = await worker(runtime, tmp_path / "foreign", owner="someone-else")
        [other] = await runtime.message_store.transcript_files(workspace_id=foreign_workspace.id, chat_id=foreign_chat.chat_id)
    else:
        other = tmp_path / "private.jsonl" if destination == "outside" else path.parent / "segment-999.jsonl"
        other.write_text('{"kind":"secret","content":"okapi"}\n')
    os.replace(path, path.with_suffix(".saved"))
    os.symlink(other, path)
    with pytest.raises(PermissionError):
        await service.search_transcript(USER, "okapi", chat_id=target)
    with pytest.raises(PermissionError):
        await service.read_transcript(USER, "0:1:0:0", chat_id=target)


async def test_paths_and_unlisted_files_are_not_transcript_targets(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    service = runtime.manager_thread
    [path] = await runtime.message_store.transcript_files(workspace_id=workspace.id, chat_id=chat.chat_id)
    path.with_name("segment-999.jsonl").write_text('{"kind":"model_message","payload":{"parts":[{"part_kind":"text","content":"unlisted-secret"}]}}\n')
    assert "No matches" in await service.search_transcript(USER, "unlisted-secret", chat_id=chat.chat_id)
    for target in (str(path), "../other", ""):
        with pytest.raises(ValueError, match="chat ID"):
            await service.search_transcript(USER, "okapi", chat_id=target)
        with pytest.raises(ValueError, match="chat ID"):
            await service.read_transcript(USER, "0:1:0:0", chat_id=target)
    with pytest.raises(shared.TranscriptQueryError):
        await service.read_transcript(USER, str(path), chat_id=chat.chat_id)
    with pytest.raises(shared.TranscriptQueryError):
        await service.read_transcript(USER, "999:1:0:0", chat_id=chat.chat_id)


async def test_search_evidence_and_reads_stay_bounded(runtime, tmp_path):
    _, chat = await worker(runtime, tmp_path, tool_output="okapi " * 30_000)
    service = runtime.manager_thread
    result = await service.search_transcript(USER, ".+", chat_id=chat.chat_id, regex=True)
    assert len(result) < 2000, "A long regex match must stay a snippet before the aggregate budget"
    assert "…" in result
    assert "okapi" in result
    ref = first_ref(await service.search_transcript(USER, "okapi", chat_id=chat.chat_id))
    assert len(await service.read_transcript(USER, ref, chat_id=chat.chat_id, chars=8000)) < 9000
    with pytest.raises(ValueError):
        await service.read_transcript(USER, ref, chat_id=chat.chat_id, chars=8001)


@pytest.mark.parametrize("query", [" ", "x" * 1001])
async def test_invalid_queries_are_bounded_before_loading_history(runtime, query):
    with pytest.raises(ValueError):
        await runtime.manager_thread.search_transcript(USER, query)
