"""Queue tombstones and slow sidecars must not invent or stall worker activity."""

from __future__ import annotations

import asyncio
import threading
from os import stat_result
from pathlib import Path
from typing import Literal

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager.archives import workspace_archived
from local_runtime.manager.service import ManagerService
from local_runtime.persistence.files.file_layout import chat_meta_path
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.schemas.storage import PendingApproval
from tests.manager.test_manager_service import runtime as runtime_fixture
from cairnly_sdk.client.ws_protocol import PromptMessage, QueuedPrompt

runtime = runtime_fixture
QueueState = Literal["queued", "starting", "removed"]


async def worker(runtime: SessionManager, tmp_path: Path) -> tuple[ManagerService, str, str]:
    manager = runtime.manager_thread
    await manager.configure("test-user", enabled=True)
    await manager.ensure_session("test-user", llm_id="test-model")
    project = await manager.create_workspace("test-user", str(tmp_path / "project"))
    chat = await manager.create_chat("test-user", project["id"])
    return manager, project["id"], chat["chat_id"]


async def queue_state(
    runtime: SessionManager, chat_id: str, state: QueueState,
) -> tuple[SqlitePromptQueueStore, QueuedPrompt]:
    queue = SqlitePromptQueueStore(runtime.session_factory)
    item = await queue.enqueue(PromptMessage(
        chat_id=chat_id, queue_id="external:manager-queue-state",
        submission_id="sub_manager_queue_state_00000001", prompt="An assigned prompt",
    ))
    if state == "removed":
        assert await queue.remove(chat_id, item.queue_id)
        assert item.submission_id is not None
        assert await queue.was_removed(chat_id, item.submission_id)
    elif state == "starting":
        claimed = await queue.claim_next(chat_id, stream_id=None)
        assert claimed is not None and claimed.state == "starting"
    return queue, item


@pytest.mark.parametrize("state,expected", [("queued", 1), ("starting", 1), ("removed", 0)])
async def test_worker_catalog_counts_only_prompts_that_can_still_start(
    runtime: SessionManager, tmp_path: Path, state: QueueState, expected: int,
) -> None:
    manager, _workspace_id, chat_id = await worker(runtime, tmp_path)
    await queue_state(runtime, chat_id, state)
    result = await manager.worker_status("test-user", [chat_id])
    assert result["chats"][0]["queued_prompt_count"] == expected


@pytest.mark.parametrize("target", ["chat", "workspace"])
@pytest.mark.parametrize("state", ["queued", "starting", "removed"])
async def test_archival_keeps_live_prompts_but_accepts_removed_retry_tombstones(
    runtime: SessionManager, tmp_path: Path, state: QueueState, target: str,
) -> None:
    manager, workspace_id, chat_id = await worker(runtime, tmp_path)
    queue, item = await queue_state(runtime, chat_id, state)
    operation = manager.archive_chat if target == "chat" else manager.archive_workspace
    identifier = chat_id if target == "chat" else workspace_id
    if state != "removed":
        with pytest.raises(ValueError, match="queued"):
            await operation("test-user", identifier)
        assert (await runtime.store.get_chat_by_id(chat_id)).status == "active"
        assert not await workspace_archived(runtime, "test-user", workspace_id)
    else:
        await operation("test-user", identifier)
        assert item.submission_id is not None
        assert await queue.was_removed(chat_id, item.submission_id)
        if target == "chat":
            assert (await runtime.store.get_chat_by_id(chat_id)).status == "archived"
        else:
            assert await workspace_archived(runtime, "test-user", workspace_id)


@pytest.mark.parametrize("kind,state", [("approval", "waiting_for_approval"), ("elicitation", "waiting_for_input")])
async def test_slow_catalog_metadata_allows_other_runtime_work_and_keeps_pending_attention(
    runtime: SessionManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, state: str,
) -> None:
    manager, workspace_id, chat_id = await worker(runtime, tmp_path)
    await runtime.message_store.write_pending_approval(
        workspace_id=workspace_id, chat_id=chat_id,
        pending=PendingApproval(kind=kind, request_id="pending-review"),
    )
    meta = chat_meta_path(runtime.settings.resolved_data_dir, workspace_id, chat_id)
    expected_revision = meta.stat().st_mtime_ns
    original_stat = Path.stat
    entered, release = threading.Event(), threading.Event()
    resumed = []

    def slow_stat(path: Path, *, follow_symlinks: bool = True) -> stat_result:
        if path == meta and not entered.is_set():
            entered.set()
            resumed.append(release.wait(2))
        return original_stat(path, follow_symlinks=follow_symlinks)

    async def unrelated_runtime_work() -> None:
        assert await asyncio.to_thread(entered.wait, 5)
        release.set()

    monkeypatch.setattr(Path, "stat", slow_stat)
    other_work = asyncio.create_task(unrelated_runtime_work())
    try:
        result = await asyncio.wait_for(manager.worker_status("test-user", [chat_id]), 10)
        await other_work
    finally:
        release.set()
        await asyncio.gather(other_work, return_exceptions=True)
    assert resumed == [True], "The event loop could not release a pending filesystem read"
    assert result["chats"][0]["state"] == state
    assert result["chats"][0]["activity"] == "attention"
    assert result["chats"][0]["history_revision"] == expected_revision


@pytest.mark.parametrize("operation", ["overview", "worker_status", "check_now"])
async def test_catalog_rechecks_owner_after_slow_filesystem_read(
    runtime: SessionManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str,
) -> None:
    manager, workspace_id, chat_id = await worker(runtime, tmp_path)
    meta = chat_meta_path(runtime.settings.resolved_data_dir, workspace_id, chat_id)
    original_stat = Path.stat
    entered, release = threading.Event(), threading.Event()
    current_user = ["test-user"]

    async def identity(**_kwargs: object) -> tuple[str, None]:
        return current_user[0], None

    def held_stat(path: Path, *, follow_symlinks: bool = True) -> stat_result:
        if path == meta:
            entered.set()
            assert release.wait(5), "Catalog metadata did not finish"
        return original_stat(path, follow_symlinks=follow_symlinks)

    async def switch_account() -> None:
        assert await asyncio.to_thread(entered.wait, 5)
        current_user[0] = "another-user"
        release.set()

    monkeypatch.setattr(runtime.auth, "effective_identity", identity)
    monkeypatch.setattr(Path, "stat", held_stat)
    switching = asyncio.create_task(switch_account())
    try:
        with pytest.raises(PermissionError, match="different authenticated user"):
            if operation == "worker_status":
                await manager.worker_status("test-user", [chat_id])
            else:
                await getattr(manager, operation)("test-user")
    finally:
        release.set()
        await asyncio.gather(switching, return_exceptions=True)
