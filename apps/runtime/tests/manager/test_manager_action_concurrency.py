"""Durable action isolation: unrelated work proceeds, retries never duplicate it."""
from __future__ import annotations

import asyncio
import hashlib
import json
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Event

import pytest
from fastapi import HTTPException
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError, SessionManager
from local_runtime.git.service import run_git
from local_runtime.git.worktrees import GitWorktrees
from local_runtime.manager import actions
from local_runtime.manager.http_router import _call
from local_runtime.manager.service import ManagerService
from local_runtime.persistence.sql.models import RuntimeMetadataModel


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings, tmp_path):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    service = manager.manager_thread
    await service.configure("test-user", enabled=True)
    await service.ensure_session("test-user", llm_id="test-model")
    project = await service.create_workspace("test-user", str(tmp_path / "project"))
    for title in ("Slow worker", "Independent worker"):
        await service.create_chat("test-user", project["id"], title=title)
    yield manager
    await manager.close_all()


async def workers(runtime):
    return {chat["title"]: chat["chat_id"] for chat in (await runtime.manager_thread.overview("test-user"))["chats"]}


async def receipt(service, action_id):
    return next(row for row in (await service.list_actions("test-user"))["actions"] if row["action_id"] == action_id)


@asynccontextmanager
async def pending_dispatch(runtime, monkeypatch):
    service = runtime.manager_thread
    chats = await workers(runtime)
    entered, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def dispatch(chat_id, prompt, submission_id):
        calls.append((chat_id, prompt, submission_id))
        entered.set()
        await release.wait()
        return {"accepted": True, "chat_id": chat_id}

    monkeypatch.setattr(service, "submit_prompt", dispatch)
    first = asyncio.create_task(service.send_message("test-user", chats["Slow worker"], "Review", action_id="slow"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        yield first, release, calls, chats
    finally:
        release.set()
        await asyncio.gather(first, return_exceptions=True)


async def test_pending_dispatch_does_not_block_stopping_an_unrelated_worker(runtime, monkeypatch):
    async with pending_dispatch(runtime, monkeypatch) as (_, _, _, chats):
        result = await asyncio.wait_for(runtime.manager_thread.stop_chat(
            "test-user", chats["Independent worker"], action_id="stop-independent",
        ), 2)
        assert result == {"stop_requested": True}
        assert (await receipt(runtime.manager_thread, "stop-independent"))["state"] == "succeeded"
        assert (await receipt(runtime.manager_thread, "slow"))["state"] == "running"


async def test_pending_dispatch_does_not_block_a_separate_workspace_mutation(runtime, monkeypatch, tmp_path):
    async with pending_dispatch(runtime, monkeypatch):
        result = await asyncio.wait_for(runtime.manager_thread.create_workspace(
            "test-user", str(tmp_path / "independent"), action_id="independent-project",
        ), 2)
        assert (await runtime.workspace_store.get(result["id"])).workspace_root == str(tmp_path / "independent")


async def test_duplicate_dispatch_waits_for_its_result_without_blocking_other_actions(runtime, monkeypatch):
    service = runtime.manager_thread
    async with pending_dispatch(runtime, monkeypatch) as (first, release, calls, chats):
        duplicate = asyncio.create_task(service.send_message("test-user", chats["Slow worker"], "Review", action_id="slow"))
        try:
            assert await asyncio.wait_for(service.stop_chat("test-user", chats["Independent worker"]), 2) == {"stop_requested": True}
            assert not duplicate.done()
            release.set()
            assert await asyncio.wait_for(duplicate, 5) == await first
            assert len(calls) == 1
        finally:
            release.set()
            await asyncio.gather(duplicate, return_exceptions=True)


async def test_cancelling_a_duplicate_does_not_cancel_the_original(runtime, monkeypatch):
    service = runtime.manager_thread
    async with pending_dispatch(runtime, monkeypatch) as (first, release, calls, chats):
        duplicate = asyncio.create_task(service.send_message("test-user", chats["Slow worker"], "Review", action_id="slow"))
        await asyncio.sleep(0)
        duplicate.cancel()
        with pytest.raises(asyncio.CancelledError):
            await duplicate
        assert not first.done()
        release.set()
        assert (await first)["accepted"] is True
        assert len(calls) == 1


@pytest.mark.parametrize("change", ["arguments", "operation"])
async def test_conflicting_retries_do_not_run_another_operation(runtime, monkeypatch, change):
    service = runtime.manager_thread
    async with pending_dispatch(runtime, monkeypatch) as (first, release, calls, chats):
        retry = asyncio.create_task(
            service.send_message("test-user", chats["Slow worker"], "Different", action_id="slow")
            if change == "arguments" else service.stop_chat("test-user", chats["Slow worker"], action_id="slow")
        )
        release.set()
        await first
        with pytest.raises(ValueError, match="different"):
            await asyncio.wait_for(retry, 5)
        assert len(calls) == 1


@pytest.mark.parametrize("change", ["disabled", "identity"])
async def test_duplicate_rechecks_authority_after_waiting(runtime, monkeypatch, change):
    service = runtime.manager_thread
    async with pending_dispatch(runtime, monkeypatch) as (_, release, _, chats):
        checked = asyncio.Event()
        require_enabled = service.require_enabled

        async def observed(user_id):
            value = await require_enabled(user_id)
            checked.set()
            return value

        monkeypatch.setattr(service, "require_enabled", observed)
        duplicate = asyncio.create_task(service.send_message("test-user", chats["Slow worker"], "Review", action_id="slow"))
        try:
            await asyncio.wait_for(checked.wait(), 5)
            if change == "disabled":
                await service.configure("test-user", enabled=False)
            else:
                async def changed_identity(**_):
                    return "another-user", None
                monkeypatch.setattr(runtime.auth, "effective_identity", changed_identity)
            release.set()
            with pytest.raises(PermissionError):
                await asyncio.wait_for(duplicate, 5)
        finally:
            release.set()
            await asyncio.gather(duplicate, return_exceptions=True)


async def test_receipt_liveness_is_scoped_to_its_owner(runtime, monkeypatch):
    service = runtime.manager_thread
    # A previous process left this owner's receipt running. Another identity
    # may independently use the same caller-supplied ID on this Runtime.
    stale_key = f"manager-action:{service.chat_id('test-user')}:" + hashlib.sha256(b"same-id").hexdigest()
    async with runtime.session_factory() as session:
        session.add(RuntimeMetadataModel(key=stale_key, value=json.dumps({
            "action_id": "same-id", "operation": "stop_chat", "fingerprint": "unused", "state": "running",
        })))
        await session.commit()
    # In-memory activity is deliberately supplied for a different user's
    # receipt; only the durable key may certify this owner's receipt as live.
    other_key = f"manager-action:{service.chat_id('another-user')}:" + hashlib.sha256(b"same-id").hexdigest()
    service._active_actions.update({"same-id", other_key})
    try:
        assert (await receipt(service, "same-id"))["state"] == "needs_review"
    finally:
        service._active_actions.clear()


@pytest.mark.parametrize("error", [RuntimeError("dispatch failed"), asyncio.CancelledError()])
async def test_interrupted_action_is_not_repeated_after_restart(runtime, monkeypatch, error):
    service = runtime.manager_thread
    chat_id = (await workers(runtime))["Slow worker"]
    attempts = []

    async def fail(*args):
        attempts.append(args)
        raise error

    monkeypatch.setattr(service, "submit_prompt", fail)
    with pytest.raises(type(error)):
        await service.send_message("test-user", chat_id, "Review", action_id="interrupted")
    restored = ManagerService(runtime)
    restored.submit_prompt = fail
    assert (await receipt(restored, "interrupted"))["state"] == "needs_review"
    with pytest.raises(ValueError, match="needs review"):
        await restored.send_message("test-user", chat_id, "Review", action_id="interrupted")
    assert len(attempts) == 1


async def test_receipt_write_failure_never_repeats_an_accepted_dispatch(runtime, monkeypatch):
    service = runtime.manager_thread
    chat_id = (await workers(runtime))["Slow worker"]
    accepted = []

    async def dispatch(*args):
        accepted.append(args)
        return {"accepted": True}

    async def failed_save(*args):
        raise OSError("disk unavailable after dispatch")

    monkeypatch.setattr(service, "submit_prompt", dispatch)
    monkeypatch.setattr(actions, "_save", failed_save)
    with pytest.raises(OSError):
        await service.send_message("test-user", chat_id, "Review", action_id="committed")
    assert (await receipt(service, "committed"))["state"] == "needs_review"
    with pytest.raises(ValueError, match="needs review"):
        await service.send_message("test-user", chat_id, "Review", action_id="committed")
    assert len(accepted) == 1


async def test_another_service_cannot_repeat_an_inflight_action(runtime, monkeypatch):
    async with pending_dispatch(runtime, monkeypatch) as (first, release, calls, chats):
        other = ManagerService(runtime)
        other.submit_prompt = runtime.manager_thread.submit_prompt
        with pytest.raises(ValueError, match="needs review"):
            await other.send_message("test-user", chats["Slow worker"], "Review", action_id="slow")
        release.set()
        assert await first == await other.send_message("test-user", chats["Slow worker"], "Review", action_id="slow")
        assert len(calls) == 1


async def test_slow_real_worktree_creation_does_not_delay_worker_stop(runtime, monkeypatch, tmp_path):
    service = runtime.manager_thread
    chats = await workers(runtime)
    _, workspace_id = await runtime.store.get_chat_ownership(chats["Slow worker"])
    root = Path((await runtime.workspace_store.get(workspace_id)).workspace_root)
    run_git(root, ["init", "--initial-branch=main"])
    run_git(root, ["config", "user.name", "Coordinator QA"])
    run_git(root, ["config", "user.email", "coordinator@example.invalid"])
    (root / "tracked.txt").write_text("retained work\n")
    run_git(root, ["add", "."])
    run_git(root, ["commit", "-m", "Initial"])
    entered, release = asyncio.Event(), Event()
    loop = asyncio.get_running_loop()
    create = GitWorktrees.create_workspace_tree

    def paused_create(self, *args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        if not release.wait(10):
            raise TimeoutError("test failed to release Git")
        return create(self, *args, **kwargs)

    monkeypatch.setattr(GitWorktrees, "create_workspace_tree", paused_create)
    creating = asyncio.create_task(service.create_worktree(
        "test-user", workspace_id, name="Independent", branch="feat/independent",
        location=str(tmp_path / "worktree"), action_id="git-create",
    ))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert await asyncio.wait_for(service.stop_chat(
            "test-user", chats["Independent worker"], action_id="stop-during-git",
        ), 2) == {"stop_requested": True}
    finally:
        release.set()
        # The stop deadline above tests isolation. Completing a real checkout
        # may take longer on a loaded host; this only bounds fixture cleanup.
        result = await asyncio.wait_for(creating, 60)
    row = await runtime.workspace_store.get(result["workspaceId"])
    assert (Path(row.workspace_root) / "tracked.txt").read_text() == "retained work\n"
    assert (await receipt(service, "git-create"))["state"] == "succeeded"


async def test_repeated_cancellation_joins_receipt_write_before_returning(runtime, monkeypatch):
    saving, release_save, saved = asyncio.Event(), asyncio.Event(), asyncio.Event()
    save = actions._save

    async def slow_save(*args):
        saving.set()
        await release_save.wait()
        await save(*args)
        saved.set()

    async with pending_dispatch(runtime, monkeypatch) as (first, _, _, _):
        monkeypatch.setattr(actions, "_save", slow_save)
        first.cancel()
        await asyncio.wait_for(saving.wait(), 5)
        first.cancel()
        try:
            done, _ = await asyncio.wait({first}, timeout=0.05)
            assert not done, "cancellation abandoned the durable receipt writer"
        finally:
            release_save.set()
            await asyncio.wait_for(saved.wait(), 5)
        with pytest.raises(asyncio.CancelledError):
            await first
        assert (await receipt(runtime.manager_thread, "slow"))["state"] == "needs_review"


async def test_parallel_project_registration_keeps_one_folder_identity(runtime, tmp_path):
    service = runtime.manager_thread
    rows = await asyncio.gather(*[
        service.create_workspace("test-user", str(tmp_path / "same-folder"), action_id=f"attach-{i}")
        for i in range(6)
    ])
    assert len({row["id"] for row in rows}) == 1
    assert len([row for row in await runtime.workspace_store.list() if row.workspace_root == str(tmp_path / "same-folder")]) == 1


async def test_delayed_rename_navigation_cannot_reopen_an_archived_project(runtime, monkeypatch):
    service = runtime.manager_thread
    chat_id = (await workers(runtime))["Slow worker"]
    _, workspace_id = await runtime.store.get_chat_ownership(chat_id)
    entered, release = asyncio.Event(), asyncio.Event()
    record = service._record_workspace

    async def delayed_record(*args, **kwargs):
        entered.set()
        await release.wait()
        return await record(*args, **kwargs)

    monkeypatch.setattr(service, "_record_workspace", delayed_record)
    renaming = asyncio.create_task(service.update_workspace(
        "test-user", workspace_id, name="Renamed project", action_id="rename-project",
    ))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        await asyncio.wait_for(service.archive_workspace(
            "test-user", workspace_id, action_id="archive-project",
        ), 2)
    finally:
        release.set()
        await asyncio.wait_for(renaming, 5)
    assert workspace_id in await service.archived_workspace_ids("test-user")
    change = next(row for row in await service.navigation_changes("test-user") if row["id"] == workspace_id)
    assert change["deleted"] is True, "a late rename restored the archived project in Desktop navigation"
    assert change["name"] == "Renamed project"


async def test_a_refused_archive_can_try_the_same_action_again(runtime, tmp_session_factory):
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage

    service = runtime.manager_thread
    chat_id = (await workers(runtime))["Slow worker"]
    queue = SqlitePromptQueueStore(tmp_session_factory)
    queued = await queue.enqueue(PromptMessage(chat_id=chat_id, prompt="Next", enqueue=True))
    with pytest.raises(ValueError, match="Clear queued prompts"):
        await service.archive_chat("test-user", chat_id, action_id="tidy")
    actions_recorded = (await service.list_actions("test-user"))["actions"]
    assert "tidy" not in [row["action_id"] for row in actions_recorded], "Nothing happened, so nothing needs review"
    assert await queue.remove(chat_id, queued.queue_id)
    assert (await service.archive_chat("test-user", chat_id, action_id="tidy"))["archived"]
    assert (await receipt(service, "tidy"))["state"] == "succeeded"


@pytest.mark.parametrize("error", [ActiveWorkspaceAgentsError("workspace", 2), TimeoutError("Workers did not stop")])
async def test_a_busy_project_is_a_conflict_rather_than_a_server_error(error):
    async def busy():
        raise error

    with pytest.raises(HTTPException) as caught:
        await _call(busy())
    assert caught.value.status_code == 409
