from __future__ import annotations

import asyncio

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.request_recovery import (
    RecoveryCheckpoint,
    RecoveryStore,
    conversation_revision,
)
from local_runtime.persistence.files.file_layout import chat_dir
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.schemas.storage import PendingApproval
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.profiles import ModelProfile
from cairnly_sdk.chat.service import ChatDomainError
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage, PromptMessage
from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings, monkeypatch):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)

    async def stream(_messages, _info):
        yield "The worker completed its normal turn."

    async def model(*_args, **_kwargs):
        return FunctionModel(stream_function=stream), LlmModelConfig(
            llm_id="test-model", display_name="Test", model_name="test-model",
        )

    async def context_window(*_args, **_kwargs):
        return 100_000

    async def not_custom(*_args, **_kwargs):
        return False

    async def fingerprint(*_args, **_kwargs):
        return None

    async def input_capabilities(*_args, **_kwargs):
        return False, False

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", not_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", fingerprint)
    monkeypatch.setattr(runtime.llm_registry, "get_input_capabilities", input_capabilities)
    yield runtime
    await runtime.close_all()


async def worker(runtime, tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    workspace = await runtime.workspace_store.upsert(str(root))
    chat = await runtime.chat_repository.create_chat(
        workspace_id=workspace.id, composer_preferences={"llm_id": "test-model"},
    )
    return workspace, chat


async def consume_turn(runtime, chat_id):
    return [event async for event in runtime.run_prompt(chat_id, prompt="Keep working")]


def checkpoint(chat_id, workspace_id, request_id="old-request"):
    return RecoveryCheckpoint(
        request_id=request_id, chat_id=chat_id, workspace_id=workspace_id,
        user_message_id="old-user-message", llm_id="test-model", history_revision="old-history",
        payload={"user_id": "test-user", "messages": []},
    )


async def test_archived_workspace_refuses_ordinary_chat_creation_without_changing_rows(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    with pytest.raises(PermissionError, match="archived"):
        await runtime.chat_repository.create_chat(workspace_id=workspace.id)
    assert [item.chat_id for item in await runtime.chat_repository.list_chats(workspace_id=workspace.id)] == [chat.chat_id]
    assert (await runtime.manager_thread.settings("test-user")).enabled is False


@pytest.mark.parametrize("archived_chat", [False, True])
async def test_restore_checks_archived_parent_before_active_noop_or_status_change(runtime, tmp_path, archived_chat):
    workspace, chat = await worker(runtime, tmp_path)
    if archived_chat:
        await runtime.chat_repository.archive_chat(chat.chat_id)
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    with pytest.raises(PermissionError, match="archived"):
        await runtime.chat_repository.restore_chat(chat.chat_id)
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == ("archived" if archived_chat else "active")


@pytest.mark.parametrize("mode", ["prompt", "compact"])
async def test_archived_workspace_refuses_runtime_turn_before_agent_construction(runtime, tmp_path, mode):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    with pytest.raises(PermissionError, match="archived"):
        if mode == "compact":
            await runtime.compact_chat(chat.chat_id)
        else:
            await consume_turn(runtime, chat.chat_id)
    assert runtime.chat_agents.get(chat.chat_id) is None
    assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []


@pytest.mark.parametrize("enqueue", [False, True])
async def test_stale_socket_prompt_is_rejected_before_fifo_or_stream_persistence(runtime, tmp_path, tmp_session_factory, enqueue):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    if enqueue:
        server._active_chats[chat.chat_id] = asyncio.current_task()
    message = PromptMessage(chat_id=chat.chat_id, prompt="Late request", enqueue=enqueue)
    try:
        ack = await server._submit_prompt("desktop", message)
        assert ack.accepted is False
        assert ack.error_code == "workspace_archived"
        assert ack.submission_id == message.submission_id
        assert await server.prompt_queue_store.list(chat.chat_id) == []
        assert await server.stream_store.load(chat.chat_id) is None
        assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    finally:
        server._active_chats.clear()
        await server.close()


@pytest.mark.parametrize("blocked_on", ["ownership", "workspace_lock"])
async def test_stop_during_workspace_admission_keeps_the_earlier_prompt_paused(
    runtime, tmp_path, tmp_session_factory, monkeypatch, blocked_on,
):
    workspace, chat = await worker(runtime, tmp_path)
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    entered, release = asyncio.Event(), asyncio.Event()
    ownership = runtime.store.get_chat_ownership
    workspace_lock = runtime.workspace_lifecycle_lock(workspace.id)
    owns_lock = blocked_on == "workspace_lock"
    if owns_lock:
        await workspace_lock.acquire()

    async def delayed_ownership(chat_id):
        owner = await ownership(chat_id)
        entered.set()
        if blocked_on == "ownership":
            await release.wait()
        return owner

    monkeypatch.setattr(runtime.store, "get_chat_ownership", delayed_ownership)
    submitting = asyncio.create_task(server._submit_prompt(
        "desktop", PromptMessage(chat_id=chat.chat_id, prompt="Sent before Stop", enqueue=True),
    ))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        # The Stop arrives after this prompt, but before the Coordinator's
        # ownership/archive guard has finished handing it to SDK admission.
        await server.handle_cancel("desktop", {"chat_id": chat.chat_id})
        release.set()
        if owns_lock:
            workspace_lock.release()
            owns_lock = False
        ack = await submitting
        assert ack.accepted and ack.disposition == "queued"
        assert chat.chat_id in server._held_queues
        assert not await server._start_next_queued_prompt("desktop", chat.chat_id)
        assert [item.prompt for item in await server.prompt_queue_store.list(chat.chat_id)] == ["Sent before Stop"]
        assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    finally:
        release.set()
        if owns_lock:
            workspace_lock.release()
        await asyncio.gather(submitting, return_exceptions=True)
        await server.close()


async def test_unarchived_worker_keeps_normal_creation_restore_and_turn_behavior(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    assert (await runtime.chat_repository.restore_chat(chat.chat_id)).status == "active"
    events = await consume_turn(runtime, chat.chat_id)
    assert any(event["type"] == "prompt_committed" for event in events)
    history = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id)
    assert "Keep working" in str(history)
    assert "The worker completed its normal turn." in str(history)


@pytest.mark.parametrize("mode", ["prompt", "compact"])
async def test_archived_chat_refuses_direct_turn_in_active_workspace(runtime, tmp_path, mode):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    with pytest.raises(PermissionError, match="archived"):
        if mode == "compact":
            await runtime.compact_chat(chat.chat_id)
        else:
            await consume_turn(runtime, chat.chat_id)
    assert runtime.chat_agents.get(chat.chat_id) is None
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "archived"
    assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []


@pytest.mark.parametrize("enqueue", [False, True])
async def test_archived_chat_refuses_socket_prompt_without_resurrection_or_fifo(runtime, tmp_path, tmp_session_factory, enqueue):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    if enqueue:
        server._active_chats[chat.chat_id] = asyncio.current_task()
    try:
        ack = await server._submit_prompt("desktop", PromptMessage(chat_id=chat.chat_id, prompt="Late request", enqueue=enqueue))
        assert ack.accepted is False
        assert ack.error_code == "chat_archived"
        assert await server.prompt_queue_store.list(chat.chat_id) == []
        assert await server.stream_store.load(chat.chat_id) is None
        assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "archived"
        assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    finally:
        server._active_chats.clear()
        await server.close()


async def test_restored_chat_discards_old_pending_recovery_and_accepts_fresh_turn(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))
    await runtime.chat_repository.archive_chat(chat.chat_id)
    assert await runtime.recovery_store.pending() == []
    await runtime.chat_repository.restore_chat(chat.chat_id)
    assert await runtime.recovery_store.pending() == []
    events = await consume_turn(runtime, chat.chat_id)
    assert any(event["type"] == "prompt_committed" for event in events)
    history = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id)
    assert "The worker completed its normal turn." in str(history)


async def test_idempotent_restore_recovers_tombstone_without_deleting_fresh_checkpoint(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.recovery_store.delete_chat(chat.chat_id)
    await runtime.chat_repository.restore_chat(chat.chat_id)
    fresh = await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id, request_id="fresh-request"))
    await runtime.chat_repository.restore_chat(chat.chat_id)
    assert await runtime.recovery_store.get(chat.chat_id) == fresh


async def test_chat_restore_preserves_permanent_workspace_deletion(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    await runtime.recovery_store.delete_workspace(workspace.id)
    await runtime.chat_repository.restore_chat(chat.chat_id)
    with pytest.raises(ValueError, match="deleted"):
        await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))


@pytest.mark.parametrize("foreign", [False, True])
async def test_purged_or_foreign_chat_restore_cannot_remove_deletion_tombstone(runtime, tmp_path, foreign):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    if foreign:
        runtime.settings.default_user_id = "other-user"
    else:
        await runtime.chat_repository.purge_chat(chat.chat_id)
    with pytest.raises(ChatDomainError if foreign else KeyError):
        await runtime.chat_repository.restore_chat(chat.chat_id)
    with pytest.raises(ValueError, match="deleted"):
        await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))


async def test_concurrent_restore_cannot_clear_a_successful_purges_tombstone(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.chat_repository.archive_chat(chat.chat_id)
    entered = asyncio.Event()
    release = asyncio.Event()
    restore_recovery = RecoveryStore.restore_chat

    async def delayed_restore(store, chat_id):
        entered.set()
        await release.wait()
        await restore_recovery(store, chat_id)

    monkeypatch.setattr(RecoveryStore, "restore_chat", delayed_restore)
    restoration = asyncio.create_task(runtime.chat_repository.restore_chat(chat.chat_id))
    await asyncio.wait_for(entered.wait(), timeout=2)
    purge = asyncio.create_task(runtime.chat_repository.purge_chat(chat.chat_id))
    try:
        # If purge can pass the suspended restore, force that interleaving.
        await asyncio.wait_for(asyncio.shield(purge), timeout=0.1)
    except TimeoutError:
        pass
    finally:
        release.set()
    restored, purged = await asyncio.gather(restoration, purge, return_exceptions=True)
    if purged is None:
        assert isinstance(restored, KeyError | ChatDomainError)
        with pytest.raises(ValueError, match="deleted"):
            await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))
    else:
        assert isinstance(purged, ValueError)
        assert restored.status == "active"
        assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "active"
        await runtime.recovery_store.create(checkpoint(chat.chat_id, workspace.id))


async def test_empty_recycle_bin_skips_a_chat_restored_after_its_snapshot(runtime, tmp_path, monkeypatch):
    workspace, restored_chat = await worker(runtime, tmp_path)
    deleted_chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id)
    await runtime.message_store.append_user_turn(
        workspace_id=workspace.id, chat_id=restored_chat.chat_id, content="Retained evidence",
    )
    await runtime.chat_repository.archive_chat(restored_chat.chat_id)
    await runtime.chat_repository.archive_chat(deleted_chat.chat_id)
    list_archived = runtime.store.list_archived_chat_ids

    async def restored_after_snapshot(*args, **kwargs):
        chat_ids = await list_archived(*args, **kwargs)
        await runtime.chat_repository.restore_chat(restored_chat.chat_id)
        return chat_ids

    monkeypatch.setattr(runtime.store, "list_archived_chat_ids", restored_after_snapshot)
    assert await runtime.chat_repository.purge_archived_chats(workspace_ids=[workspace.id]) == 1
    assert (await runtime.store.get_chat_by_id(restored_chat.chat_id)).status == "active"
    history = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=restored_chat.chat_id)
    assert "Retained evidence" in str(history)
    await runtime.recovery_store.create(checkpoint(restored_chat.chat_id, workspace.id))
    with pytest.raises(KeyError):
        await runtime.store.get_chat_by_id(deleted_chat.chat_id)
    with pytest.raises(ValueError, match="deleted"):
        await runtime.recovery_store.create(checkpoint(deleted_chat.chat_id, workspace.id))


@pytest.mark.parametrize("mode", ["prompt", "compact"])
async def test_archive_refuses_worker_during_agent_start_without_waiting_for_turn(runtime, tmp_path, monkeypatch, mode):
    workspace, chat = await worker(runtime, tmp_path)
    starting = asyncio.Event()
    release = asyncio.Event()
    build = runtime._get_or_build_agent

    async def blocked_build(chat_id):
        starting.set()
        await release.wait()
        return await build(chat_id)

    monkeypatch.setattr(runtime, "_get_or_build_agent", blocked_build)
    turn = asyncio.create_task(runtime.compact_chat(chat.chat_id) if mode == "compact" else consume_turn(runtime, chat.chat_id))
    try:
        await asyncio.wait_for(starting.wait(), timeout=2)
        with pytest.raises(ValueError, match="running|starting"):
            await asyncio.wait_for(runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True), timeout=2)
        assert workspace.id not in await runtime.manager_thread.archived_workspace_ids("test-user")
    finally:
        release.set()
        await turn
    assert chat.chat_id not in runtime.workspace_pending_chat_ids()
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)


async def test_pending_socket_slot_prevents_archive_before_runtime_turn_starts(runtime, tmp_path, monkeypatch):
    workspace, chat = await worker(runtime, tmp_path)
    server = RuntimeSocketIOServer()
    server.manager = runtime
    release = asyncio.Event()

    async def delayed_prompt(*_args, **_kwargs):
        await release.wait()

    monkeypatch.setattr(server, "handle_prompt", delayed_prompt)
    try:
        ack = await server._submit_prompt("desktop", PromptMessage(chat_id=chat.chat_id, prompt="Start later"))
        assert ack.accepted is True
        assert runtime.chat_agents.get(chat.chat_id) is None
        with pytest.raises(ValueError, match="running"):
            await asyncio.wait_for(runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True), timeout=2)
        assert workspace.id not in await runtime.manager_thread.archived_workspace_ids("test-user")
    finally:
        release.set()
        await server.close()


@pytest.mark.parametrize("entry", ["approval", "elicitation", "model"])
@pytest.mark.parametrize("target", ["workspace", "chat"])
async def test_archived_worker_cannot_resume_through_an_alternate_turn_entry(runtime, tmp_path, monkeypatch, entry, target):
    workspace, chat = await worker(runtime, tmp_path)
    if target == "workspace":
        await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    else:
        await runtime.chat_repository.archive_chat(chat.chat_id)

    async def forbidden_build(_chat_id):
        raise AssertionError("Archived worker reached agent construction")

    monkeypatch.setattr(runtime, "_get_or_build_agent", forbidden_build)
    if entry == "approval":
        turn = runtime.resume_pending_approval(chat.chat_id, ApprovalResponseMessage(request_id="old-approval"))
    elif entry == "elicitation":
        turn = runtime.resume_pending_elicitation(
            chat.chat_id,
            ElicitationRequest(elicitation_id="old-elicitation", server_alias="test", message="Confirm"),
            ElicitationResponse(elicitation_id="old-elicitation"),
            user_message_id="old-user-message",
        )
    else:
        turn = runtime.resume_model_request(checkpoint(chat.chat_id, workspace.id))
    with pytest.raises(PermissionError, match="archived"):
        _ = [event async for event in turn]
    assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == []
    assert chat.chat_id not in runtime.workspace_pending_chat_ids()


async def test_recovery_validation_refuses_archived_parent_with_retained_active_chat(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    record = checkpoint(chat.chat_id, workspace.id).model_copy(update={
        "history_revision": await conversation_revision(runtime.message_store, workspace.id, chat.chat_id),
        "payload": {"user_id": "test-user", "messages": [], "gateway_backed": True},
    })
    assert await runtime.validate_model_recovery(record) is True
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "active"
    assert await runtime.validate_model_recovery(record) is False


@pytest.mark.parametrize("target", ["workspace", "chat"])
async def test_archived_source_cannot_fork_an_execution_chat_or_prepare_files(runtime, tmp_path, target):
    workspace, chat = await worker(runtime, tmp_path)
    message_id = await runtime.message_store.append_user_turn(workspace_id=workspace.id, chat_id=chat.chat_id, content="Original evidence")
    if target == "workspace":
        await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    else:
        await runtime.chat_repository.archive_chat(chat.chat_id)
    chats_path = chat_dir(runtime.settings.resolved_data_dir, workspace.id, chat.chat_id).parent
    before = {path.name for path in chats_path.iterdir()}
    with pytest.raises(PermissionError, match="archived"):
        await runtime.chat_repository.fork_chat(chat.chat_id, message_id)
    assert {path.name for path in chats_path.iterdir()} == before
    active = await runtime.chat_repository.list_chats(workspace_id=workspace.id)
    assert [item.chat_id for item in active] == ([chat.chat_id] if target == "workspace" else [])


READ_ONLY_MANAGER_TOOLS = {
    "manager_overview", "manager_read_chat", "manager_search_chats", "manager_actions", "web_fetch",
    "manager_archives", "manager_list_worktrees", "search_transcript", "read_transcript",
    "current_time", "list_memory", "search_memory", "read_memory_entry",
    "manager_list_scheduled_tasks", "manager_read_scheduled_task", "manager_list_agents", "execute", "show_user_message",
}


@pytest.mark.parametrize("read_only", [True, False])
@pytest.mark.parametrize("authority", ["stored", "legacy", "missing_legacy_source"])
async def test_coordinator_model_recovery_preserves_admitted_authority(runtime, monkeypatch, read_only, authority):
    await runtime.manager_thread.configure("test-user", enabled=True)
    session = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    entered = asyncio.Event()
    tool_sets = []

    async def stream(_messages, info):
        tool_sets.append({tool.name for tool in info.function_tools})
        if len(tool_sets) == 1:
            entered.set()
            await asyncio.Event().wait()
        yield "The recovered Coordinator completed its original request."

    async def model(*_args, **_kwargs):
        # A model offered native web search is never replayed (provider-side
        # work may have run), so recovery needs one without native tools.
        return FunctionModel(stream_function=stream, profile=ModelProfile(supported_native_tools=frozenset())), LlmModelConfig(
            llm_id="test-model", display_name="Test", model_name="test-model",
        )

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    message = PromptMessage(
        chat_id=session["chat_id"], prompt="Check current work" if read_only else "Manage current work",
        submission_id="sub_manager_check_resume" if read_only else "sub_user_resume_original",
    )

    async def original_turn():
        return [event async for event in runtime.run_prompt(
            message.chat_id, prompt=message.prompt, submission_id=message.submission_id,
            submission_payload_hash=message.submission_payload_hash(),
        )]

    turn = asyncio.create_task(original_turn())
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
    finally:
        turn.cancel()
        with pytest.raises(asyncio.CancelledError):
            await turn
    record = await runtime.recovery_store.get(message.chat_id)
    assert record is not None and record.recoverable
    assert record.manager_observation_only is read_only
    if authority != "stored":
        changes = {"manager_observation_only": None}
        if authority == "missing_legacy_source":
            changes["user_message_id"] = "missing-original-user-message"
        record = await runtime.recovery_store.update(message.chat_id, record.request_id, **changes)
    await runtime.chat_agents.close(message.chat_id)
    events = [event async for event in runtime.resume_model_request(record)]
    assert any(event["type"] == "committed_message" for event in events)
    expected_read_only = read_only or authority == "missing_legacy_source"
    if authority != "missing_legacy_source":
        assert tool_sets[1] == tool_sets[0]
    # Without native web search, the local search tool stands in, read-only too.
    assert (tool_sets[1] == READ_ONLY_MANAGER_TOOLS | {"duckduckgo_search"}) is expected_read_only


@pytest.mark.parametrize("read_only", [True, False])
async def test_legacy_coordinator_approval_resume_keeps_original_authority(runtime, tmp_path, monkeypatch, read_only):
    workspace, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.configure("test-user", enabled=True)
    session = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    tools = []

    async def stream(_messages, info):
        tools.append({tool.name for tool in info.function_tools})
        yield "The pending request has been handled."

    async def model(*_args, **_kwargs):
        return FunctionModel(stream_function=stream), LlmModelConfig(
            llm_id="test-model", display_name="Test", model_name="test-model",
        )

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    user_message_id = await runtime.message_store.append_user_turn(
        workspace_id=session["workspace_id"], chat_id=session["chat_id"],
        content="Observe current work" if read_only else "Rename the worker",
        ui_meta={"submission_id": "sub_manager_check_legacy" if read_only else "sub_user_legacy_original"},
    )
    deferred = ModelResponse(parts=[ToolCallPart(
        tool_name="manager_update_chat", tool_call_id="pending-rename",
        args={"chat_id": chat.chat_id, "title": "Resumed rename"},
    )])
    await runtime.message_store.write_pending_approval(
        workspace_id=session["workspace_id"], chat_id=session["chat_id"],
        pending=PendingApproval(
            request_id="legacy-approval", user_message_id=user_message_id,
            wire_tool_calls=[{"tool_name": "manager_update_chat", "tool_call_id": "pending-rename"}],
            deferred_messages=runtime.message_store.dump_messages([deferred]),
        ),
    )
    response = ApprovalResponseMessage(
        request_id="legacy-approval", decisions={"pending-rename": {"approved": True}},
    )
    events = [event async for event in runtime.resume_pending_approval(session["chat_id"], response)]
    assert any(event["type"] == "committed_message" for event in events)
    assert ((await runtime.store.get_chat_by_id(chat.chat_id)).title == "Resumed rename") is not read_only
    assert (tools[-1] == READ_ONLY_MANAGER_TOOLS) is read_only


async def test_new_coordinator_approval_persists_user_mutation_authority(runtime, tmp_path, monkeypatch):
    _, chat = await worker(runtime, tmp_path)
    await runtime.manager_thread.configure("test-user", enabled=True)
    session = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    suspended = asyncio.Event()
    tool_sets = []

    async def stream(_messages, info):
        tool_sets.append({tool.name for tool in info.function_tools})
        if len(tool_sets) == 1:
            yield {0: DeltaToolCall(
                name="manager_update_chat", tool_call_id="fresh-rename",
                json_args='{"chat_id":"' + chat.chat_id + '","title":"Fresh resumed rename"}',
            )}
        else:
            yield "The worker has been renamed."

    async def model(*_args, **_kwargs):
        return FunctionModel(stream_function=stream), LlmModelConfig(
            llm_id="test-model", display_name="Test", model_name="test-model",
        )

    async def pause_approval(_requests, *, on_published, **_kwargs):
        await on_published("fresh-approval", [{
            "tool_name": "manager_update_chat", "tool_call_id": "fresh-rename",
        }])
        suspended.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    monkeypatch.setattr("local_runtime.manager.agent.build_auto_reviewer", lambda **_kwargs: None)
    monkeypatch.setattr("local_runtime.chat.turn.runner.request_approval", pause_approval)

    async def original_turn():
        return [event async for event in runtime.run_prompt(session["chat_id"], prompt="Rename the worker")]

    turn = asyncio.create_task(original_turn())
    try:
        await asyncio.wait_for(suspended.wait(), timeout=3)
    finally:
        turn.cancel()
        with pytest.raises(asyncio.CancelledError):
            await turn
    pending = await runtime.message_store.read_pending_approval(
        workspace_id=session["workspace_id"], chat_id=session["chat_id"],
    )
    assert pending.manager_observation_only is False
    await runtime.chat_agents.close(session["chat_id"])
    response = ApprovalResponseMessage(
        request_id=pending.request_id, decisions={"fresh-rename": {"approved": True}},
    )
    _ = [event async for event in runtime.resume_pending_approval(session["chat_id"], response)]
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).title == "Fresh resumed rename"
    assert tool_sets[1] == tool_sets[0]


@pytest.mark.parametrize("entry", ["direct_cached", "socket_fifo"])
async def test_account_switch_during_archive_lookup_cannot_admit_old_users_work(
    runtime, tmp_path, tmp_session_factory, monkeypatch, entry,
):
    workspace, chat = await worker(runtime, tmp_path)
    from local_runtime.manager.archives import workspace_archived

    if entry == "direct_cached":
        await consume_turn(runtime, chat.chat_id)
    before = await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id)

    async def switched_after_lookup(*args):
        archived = await workspace_archived(*args)
        runtime.settings.default_user_id = "other-user"
        return archived

    if entry == "direct_cached":
        monkeypatch.setattr("local_runtime.chat.sessions.workspace_archived", switched_after_lookup)
        denial = None
        try:
            await consume_turn(runtime, chat.chat_id)
        except Exception as error:
            denial = error
        assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == before
        assert isinstance(denial, PermissionError)
    else:
        monkeypatch.setattr("local_runtime.runtime.socket_server.workspace_archived", switched_after_lookup)
        server = RuntimeSocketIOServer()
        server.manager = runtime
        server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
        server._active_chats[chat.chat_id] = asyncio.current_task()
        try:
            ack = await server._submit_prompt(
                "old-desktop", PromptMessage(chat_id=chat.chat_id, prompt="Late old-account work", enqueue=True),
            )
            assert ack.accepted is False
            assert await server.prompt_queue_store.list(chat.chat_id) == []
            assert await server.stream_store.load(chat.chat_id) is None
        finally:
            server._active_chats.clear()
            await server.close()
    assert await runtime.message_store.read_ui_history(workspace_id=workspace.id, chat_id=chat.chat_id) == before


@pytest.mark.parametrize("authority_change", ["account", "disabled"])
@pytest.mark.parametrize("boundary", ["preferences", "archive_lookup"])
async def test_coordinator_worker_creation_rechecks_authority_after_loading_preferences(
    runtime, tmp_path, monkeypatch, authority_change, boundary,
):
    workspace, chat = await worker(runtime, tmp_path)
    service = runtime.manager_thread
    await service.configure("test-user", enabled=True)
    session = await service.ensure_session("test-user", llm_id="test-model")
    get_chat = runtime.store.get_chat_by_id

    async def change_authority():
        if authority_change == "account":
            runtime.settings.default_user_id = "other-user"
        else:
            await service.configure("test-user", enabled=False)

    async def changed_after_preferences(chat_id):
        current = await get_chat(chat_id)
        if chat_id == session["chat_id"]:
            await change_authority()
        return current

    if boundary == "preferences":
        monkeypatch.setattr(runtime.store, "get_chat_by_id", changed_after_preferences)
    else:
        from local_runtime.manager.archives import workspace_archived

        async def changed_after_archive(*args):
            archived = await workspace_archived(*args)
            await change_authority()
            return archived

        monkeypatch.setattr("local_runtime.chat.repository.workspace_archived", changed_after_archive)
    denial = None
    try:
        await service.create_chat("test-user", workspace.id, title="Late stale creation")
    except PermissionError as error:
        denial = error
    retained = await runtime.chat_repository.list_chats(workspace_id=workspace.id, user_id="test-user")
    assert [item.chat_id for item in retained] == [chat.chat_id]
    assert isinstance(denial, PermissionError)


async def test_ordinary_creation_keeps_explicit_owner_without_coordinator_feature(runtime, tmp_path):
    workspace, _ = await worker(runtime, tmp_path)
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id="explicit-worker-owner")
    assert chat.user_id == "explicit-worker-owner"
    assert chat.status == "active"
    assert (await runtime.manager_thread.settings("test-user")).enabled is False


async def test_enabled_coordinator_creation_keeps_normal_worker_permissions(runtime, tmp_path):
    workspace, _ = await worker(runtime, tmp_path)
    await runtime.manager_thread.configure("test-user", enabled=True)
    await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    result = await runtime.manager_thread.create_chat("test-user", workspace.id, title="New assigned worker")
    chat = await runtime.store.get_chat_by_id(result["chat_id"])
    assert chat.user_id == "test-user"
    assert chat.status == "active"
    assert chat.metadata["composer_preferences"]["llm_id"] == "test-model"
    assert chat.metadata["composer_preferences"]["auto_mode"] is True


@pytest.mark.parametrize("mode", ["continue", "regenerate"])
@pytest.mark.parametrize("read_only", [True, False])
async def test_progress_check_ui_restart_preserves_read_only(runtime, monkeypatch, mode, read_only):
    await runtime.manager_thread.configure("test-user", enabled=True)
    own = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    entered = asyncio.Event()
    observed = []

    async def stream(messages, info):
        observed.append({tool.name for tool in info.function_tools})
        if len(observed) <= 2:
            yield "I am checking progress."
            entered.set()
            await asyncio.Event().wait()
        yield "Resumed progress."

    async def model(*args, **kwargs):
        return FunctionModel(stream_function=stream), LlmModelConfig(
            llm_id="test-model", model_name="test-model"
        )

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)

    async def run(message):
        return [
            event
            async for event in runtime.run_prompt(
                message.chat_id,
                prompt=message.prompt,
                mode=message.mode,
                parent_message_id=message.parent_message_id,
                submission_id=message.submission_id,
                submission_payload_hash=message.submission_payload_hash(),
            )
        ]

    original = PromptMessage(
        chat_id=own["chat_id"],
        prompt="Progress check. Report progress only.",
        submission_id="sub_manager_check_review_probe" if read_only else "sub_user_review_probe",
    )
    running = asyncio.create_task(run(original))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert await runtime.request_stop(own["chat_id"])
        await asyncio.wait_for(running, 10)
    finally:
        if not running.done():
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)

    rows = load_for_ui(
        await runtime.message_store.read_ui_history(
            workspace_id=own["workspace_id"], chat_id=own["chat_id"]
        ),
        chat_id=own["chat_id"],
    )
    users = [row for row in rows if row["role"] == "user"]
    assistants = [row for row in rows if row["role"] == "assistant"]
    assert users[-1]["metadata"]["submission_id"].startswith("sub_manager_check_") is read_only
    assert assistants[-1]["finish_reason"] == "user_stopped", assistants[-1]
    for iteration in range(2):
        entered.clear()
        await runtime.chat_agents.close(own["chat_id"])
        followup = PromptMessage(
            chat_id=own["chat_id"],
            prompt="" if mode == "continue" else original.prompt,
            mode=mode,
            parent_message_id=(assistants if mode == "continue" else users)[-1]["message_id"],
        )
        followup_task = asyncio.create_task(run(followup))
        try:
            if iteration == 0:
                await asyncio.wait_for(entered.wait(), 5)
                await runtime.request_stop(own["chat_id"])
            events = await asyncio.wait_for(followup_task, 10)
        finally:
            if not followup_task.done():
                followup_task.cancel()
                await asyncio.gather(followup_task, return_exceptions=True)
        assert not [event for event in events if event["type"] == "error"], events
        rows = load_for_ui(
            await runtime.message_store.read_ui_history(
                workspace_id=own["workspace_id"], chat_id=own["chat_id"]
            ),
            chat_id=own["chat_id"],
        )
        users = [row for row in rows if row["role"] == "user"]
        assistants = [row for row in rows if row["role"] == "assistant"]
        assert ("manager_send_message" not in observed[-1]) is read_only
    assert len(observed) == 3
    assert all(names == observed[0] for names in observed)
