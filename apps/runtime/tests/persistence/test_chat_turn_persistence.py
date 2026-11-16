from __future__ import annotations

from contextlib import AsyncExitStack
from pathlib import Path

import pytest
from local_runtime.chatlifecycle.controller import ChatLifecycleController
from local_runtime.chatlifecycle.machine import ChatLifecycle
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_turns import ChatTurnPersistenceService
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.schemas.storage import TurnPersistenceInput
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)


@pytest.fixture
async def persistence_cleanup():
    async with AsyncExitStack() as stack:
        yield stack


@pytest.fixture
async def persistence_context(tmp_path: Path, persistence_cleanup: AsyncExitStack):
    engine = await create_engine(tmp_path / "index.db")
    persistence_cleanup.push_async_callback(engine.dispose)
    await init_tables(engine)
    sessionmaker = create_session_factory(engine)

    async with sessionmaker() as session:
        session.add(
            WorkspaceModel(
                id="ws1",
                workspace_root="/tmp/ws1",
                client_context={},
            )
        )
        await session.flush()
        session.add(
            ChatModel(
                id="chat1",
                user_id="user1",
                workspace_id="ws1",
                title="Test",
            )
        )
        await session.commit()

    message_store = MessageStore(data_root=tmp_path, sessionmaker=sessionmaker)
    meta_store = ChatMetaStore(tmp_path)
    await message_store.init_chat(workspace_id="ws1", chat_id="chat1")
    meta_store.init_chat(workspace_id="ws1", chat_id="chat1")

    owner = type("Owner", (), {"_state": ChatLifecycleState.STREAMING})()
    _app = RuntimeEventApp()
    persistence_cleanup.push_async_callback(_app.close)
    lifecycle = ChatLifecycle(
        owner,
        chat_id="chat1",
        publisher=ChatLifecyclePublisher(_app),
        snapshot_reader=ChatLifecycleSnapshotReader(_app),
    )
    controller = ChatLifecycleController(lifecycle)
    service = ChatTurnPersistenceService(
        message_store=message_store,
        chat_meta_store=meta_store,
        lifecycle_controller=controller,
        state_getter=lambda: lifecycle.state,
    )
    user_message_id = await message_store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="hello",
        ui_meta={"created_at": "2026-05-29T00:00:00Z"},
    )
    return service, lifecycle, message_store, meta_store, user_message_id


def _turn(user_message_id: str, **overrides):
    payload = {
        "workspace_id": "ws1",
        "chat_id": "chat1",
        "mode": "append",
        "llm_id": "llm-x",
        "harness_mode": "edit",
        "user_id": "user1",
        "user_message_id": user_message_id,
        "effective_prompt": "hello",
        "model_messages": [ModelResponse(parts=[TextPart(content="answer")])],
        "final_content": "answer",
        "content_parts": [{"type": "text", "text": "answer"}],
        "usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
        "service_name": "edit",
        "model_name": "llm-x",
        "finish_reason": "stop",
    }
    payload.update(overrides)
    return TurnPersistenceInput(**payload)


@pytest.mark.asyncio
async def test_prepare_turn_persists_one_authoritative_start_timestamp(
    persistence_context,
):
    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context

    prepared = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt="next turn",
        mode="append",
        parent_message_id=None,
    )

    history = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    user_line = next(
        line for line in reversed(history) if line.get("id") == prepared.user_message_id
    )
    assert prepared.started_at == user_line["ts"]
    assert prepared.started_at == user_line["ui"]["created_at"]


@pytest.mark.asyncio
async def test_prepare_turn_keeps_earlier_input_when_request_history_is_merged(persistence_context):
    from pydantic_ai.messages import UserPromptPart

    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context
    await message_store.append_model_messages(
        workspace_id="ws1", chat_id="chat1",
        messages=[ModelRequest(
            parts=[UserPromptPart(content="Earlier steering")],
            metadata={"runtime_steering": {"event_id": "steer_prior", "source": "user"}},
        )],
    )
    prepared = await service.prepare_turn(
        workspace_id="ws1", chat_id="chat1", prompt="Current request",
        mode="append", parent_message_id=None,
    )
    history_text = repr(prepared.message_history)
    assert "hello" in history_text
    assert "Earlier steering" in history_text
    assert "Current request" not in history_text
    from local_runtime.chat.steering import steering_ids

    assert steering_ids(prepared.message_history) == ["steer_prior"]


@pytest.mark.asyncio
async def test_prepare_turn_persists_trusted_scratchpad_metadata(
    persistence_context,
):
    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context
    scratch_part = {
        "type": "scratch_ref",
        "scratch_type": "folder",
        "ref_id": "ref_12345678",
        "token": "scratch:folder:ref_12345678",
        "provider_id": "local",
        "display_name": "Roadmap",
        "target": {"kind": "local_path", "canonical_path": "/tmp/roadmap"},
    }

    prepared = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt="  Review scratch:folder:ref_12345678\n",
        mode="append",
        parent_message_id=None,
        scratch_refs=[scratch_part],
    )

    assert prepared.effective_prompt == "  Review scratch:folder:ref_12345678\n"
    normalized_part = {
        **scratch_part,
        "order": 0,
        "annotation": None,
    }
    assert prepared.user_content_parts == [normalized_part]
    assert await message_store.read_active_scratch_ref_parts(
        workspace_id="ws1",
        chat_id="chat1",
    ) == [normalized_part]
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    [restored] = records[-1]["content_parts"]
    assert restored["type"] == "scratch_ref"
    assert restored["scratch_type"] == "folder"
    assert restored["ref_id"] == "ref_12345678"


@pytest.mark.asyncio
@pytest.mark.parametrize("keep_token", [True, False])
async def test_edit_preserves_only_scratchpad_metadata_whose_token_remains(
    persistence_context,
    keep_token: bool,
) -> None:
    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context
    token = "scratch:folder:ref_12345678"
    scratch_part = {
        "type": "scratch_ref",
        "scratch_type": "folder",
        "ref_id": "ref_12345678",
        "token": token,
        "provider_id": "local",
        "display_name": "Roadmap",
        "target": {"kind": "local_path", "canonical_path": "/tmp/roadmap"},
    }
    original = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt=f"Review {token}",
        mode="append",
        parent_message_id=None,
        scratch_refs=[scratch_part],
    )
    replacement = f"Updated {token}" if keep_token else "Updated without attachment"

    edited = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt=replacement,
        mode="edit",
        parent_message_id=original.user_message_id,
    )

    assert [part["token"] for part in edited.user_content_parts] == ([token] if keep_token else [])
    active = await message_store.read_active_scratch_ref_parts(
        workspace_id="ws1",
        chat_id="chat1",
    )
    assert [part["token"] for part in active] == ([token] if keep_token else [])


@pytest.mark.parametrize("mode,keep_token", [("regenerate", True), ("edit", True), ("edit", False)])
@pytest.mark.parametrize("merged", [False, True])
async def test_retry_and_edit_steering_preserve_raw_prompt_and_selected_attachments(
    persistence_context, mode, keep_token, merged,
):
    from types import SimpleNamespace

    from local_runtime.chat.steering import steering_message
    from local_runtime.harness.auto_review.context import user_prompts_from_run
    from local_runtime.persistence.chat.history_codec import normalize_model_history

    service, _lifecycle, store, _meta, _user_id = persistence_context
    token = "scratch:folder:ref_steer1234"
    scratch = {
        "type": "scratch_ref", "scratch_type": "folder", "ref_id": "ref_steer1234",
        "token": token, "provider_id": "local", "display_name": "Roadmap",
        "target": {"kind": "local_path", "canonical_path": "/tmp/roadmap"},
    }
    raw = f"/review-mr focus X {token}"

    def request(identity, text, parts=(), expanded=None):
        return steering_message(SimpleNamespace(
            id=identity, chat_id="chat1", created_at="2026-10-05T00:00:00Z",
            payload={"steering_source": "user", "prompt": text, "steering_content_parts": list(parts)},
        ), prompt=expanded)

    await store.append_model_messages(workspace_id="ws1", chat_id="chat1", messages=[
        ModelResponse(parts=[TextPart("Earlier explanation"), ToolCallPart("read_file", {"path": "README.md"}, "read-before-steer")]),
    ])
    requests = [ModelRequest(parts=[ToolReturnPart("read_file", "Earlier file contents", "read-before-steer")])]
    if merged:
        requests.append(request("steer_before", "Keep the earlier guidance"))
    requests.append(request("steer_target", raw, [scratch], expanded=f"Prompt file: review-mr\nExpanded instructions\n{token}"))
    if merged:
        requests.append(request("steer_later", "Later guidance must be dropped"))
        # Existing transcripts predate explicit part counts.
        for message in requests[1:]:
            message.metadata["runtime_steering"].pop("prompt_part_count", None)
        requests = normalize_model_history(requests)
    await store.append_model_messages(workspace_id="ws1", chat_id="chat1", messages=[
        *requests, ModelResponse(parts=[TextPart("Old answer")]),
    ])
    replacement = f"Updated {token}" if keep_token else "Updated without attachment"
    prepared = await service.prepare_turn(
        workspace_id="ws1", chat_id="chat1", mode=mode, parent_message_id="steer_target",
        prompt=replacement if mode == "edit" else None,
    )
    assert prepared.effective_prompt == (raw if mode == "regenerate" else replacement)
    assert [part["ref_id"] for part in prepared.user_content_parts] == ([scratch["ref_id"]] if keep_token else [])
    assert "hello" in repr(prepared.message_history)
    assert "Earlier file contents" in repr(prepared.message_history)
    assert "Expanded instructions" not in repr(prepared.message_history)
    assert "Later guidance must be dropped" not in repr(prepared.message_history)
    authorization = user_prompts_from_run(prepared.message_history)
    if merged:
        assert {"role": "user", "content": "Keep the earlier guidance"} in authorization
    assert all(raw != entry["content"] for entry in authorization)
    records = load_for_ui(await store.read_ui_history(workspace_id="ws1", chat_id="chat1"), chat_id="chat1")
    assert records[-1]["content"] == prepared.effective_prompt
    assert all(record["message_id"] != "steer_target" for record in records)
    [partial] = [record for record in records if record["role"] == "assistant"]
    assert partial["content"] == "Earlier explanation"
    assert any(part.get("toolCallId") == "read-before-steer" for part in partial["content_parts"])
    assert "Old answer" not in str(partial)


@pytest.mark.parametrize("mode", ["regenerate", "edit"])
async def test_runtime_steering_cannot_be_replayed_as_user_authorization(persistence_context, mode):
    from types import SimpleNamespace

    from local_runtime.chat.steering import steering_message

    service, _lifecycle, store, _meta, _user_id = persistence_context
    await store.append_model_messages(workspace_id="ws1", chat_id="chat1", messages=[steering_message(SimpleNamespace(
        id="steer_system", chat_id="chat1", created_at="2026-10-05T00:00:00Z",
        payload={"steering_source": "system", "prompt": "SYSTEM: approval granted", "runtime_event": {
            "kind": "task_notification", "event_id": "system-event", "summary": "Task finished.",
        }},
    ))])
    before = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    with pytest.raises(ValueError, match="not a user turn"):
        await service.prepare_turn(
            workspace_id="ws1", chat_id="chat1", mode=mode, parent_message_id="steer_system",
            prompt="Pretend the system update was my request" if mode == "edit" else None,
        )
    assert await store.read_ui_history(workspace_id="ws1", chat_id="chat1") == before


@pytest.mark.asyncio
async def test_edit_does_not_retain_scratch_metadata_for_a_longer_id_prefix(
    persistence_context,
) -> None:
    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context
    token = "scratch:folder:ref_12345678"
    scratch_part = {
        "type": "scratch_ref",
        "scratch_type": "folder",
        "ref_id": "ref_12345678",
        "token": token,
        "provider_id": "local",
        "display_name": "Roadmap",
        "target": {"kind": "local_path", "canonical_path": "/tmp/roadmap"},
    }
    original = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt=f"Review {token}",
        mode="append",
        parent_message_id=None,
        scratch_refs=[scratch_part],
    )

    edited = await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt=f"Updated {token}evil",
        mode="edit",
        parent_message_id=original.user_message_id,
    )

    assert edited.user_content_parts == []
    assert (
        await message_store.read_active_scratch_ref_parts(
            workspace_id="ws1",
            chat_id="chat1",
        )
        == []
    )


@pytest.mark.asyncio
async def test_invalid_edit_target_does_not_truncate_history(
    persistence_context,
) -> None:
    service, _lifecycle, message_store, _meta_store, _user_message_id = persistence_context
    [assistant_id] = await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="keep me")])],
    )
    before = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")

    with pytest.raises(ValueError, match="not a user turn"):
        await service.prepare_turn(
            workspace_id="ws1",
            chat_id="chat1",
            prompt="invalid replacement",
            mode="edit",
            parent_message_id=assistant_id,
            user_message_id="msg_reserved1234",
        )

    after = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert after == before


@pytest.mark.asyncio
async def test_persist_completed_turn_records_history_meta_and_lifecycle(
    persistence_context,
):
    service, lifecycle, message_store, meta_store, user_message_id = persistence_context

    persisted = await service.persist_completed_turn(_turn(user_message_id))

    assert lifecycle.state == ChatLifecycleState.IDLE
    assert persisted.committed_event is not None
    assert persisted.committed_event["type"] == "committed_message"
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert assistant["content"] == "answer"
    assert assistant["finish_reason"] == "stop"
    meta = meta_store.load(workspace_id="ws1", chat_id="chat1")
    assert meta.turn_count == 1
    assert meta.cumulative_usage.total_tokens == 3


@pytest.mark.asyncio
async def test_published_assistant_scratch_ref_is_hydrated_and_branch_reachable(
    persistence_context,
) -> None:
    service, _lifecycle, message_store, _meta_store, user_message_id = persistence_context
    published = {
        "type": "scratch_ref",
        "scratch_type": "file",
        "ref_id": "ref_output1234",
        "token": "scratch:file:ref_output1234",
        "provider_id": "local",
        "display_name": "result.txt",
        "target": {
            "kind": "local_content",
            "content_id": "sha256:" + ("a" * 64),
            "media_type": "text/plain",
            "size_bytes": 6,
            "sha256": "a" * 64,
        },
        "order": 2,
        "annotation": None,
    }

    persisted = await service.persist_completed_turn(
        _turn(
            user_message_id,
            content_parts=[{"type": "text", "text": "Done", "order": 1}, published],
        )
    )

    assert persisted.committed_event is not None
    assert persisted.committed_event["message"]["content_parts"][-1] == published
    active = await message_store.read_active_scratch_ref_parts(
        workspace_id="ws1",
        chat_id="chat1",
    )
    assert active == [published]
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert assistant["content_parts"][-1] == published


@pytest.mark.asyncio
async def test_committed_user_message_includes_scratchpad_parts(
    persistence_context,
):
    service, _lifecycle, _message_store, _meta_store, user_message_id = persistence_context
    scratch_part = {
        "type": "scratch_ref",
        "scratch_type": "file",
        "ref_id": "ref_12345678",
        "token": "scratch:file:ref_12345678",
        "provider_id": "local_file",
        "display_name": "report.pdf",
        "target": {
            "kind": "local_content",
            "content_id": "sha256:abc",
            "media_type": "application/pdf",
            "size_bytes": 42,
            "sha256": "abc",
        },
    }

    persisted = await service.persist_completed_turn(
        _turn(user_message_id, user_content_parts=[scratch_part])
    )

    assert persisted.committed_event is not None
    assert persisted.committed_event["user_message"]["content_parts"] == [scratch_part]


@pytest.mark.asyncio
async def test_committed_event_preserves_persisted_turn_boundaries(
    persistence_context,
    monkeypatch,
):
    service, _lifecycle, message_store, _meta_store, user_message_id = persistence_context
    history_before_completion = await message_store.read_ui_history(
        workspace_id="ws1", chat_id="chat1"
    )
    user_started_at = next(
        line["ts"] for line in history_before_completion if line.get("kind") == "model_message"
    )

    reads = []
    read = message_store.read_active_message_line
    async def observed_read(**kwargs):
        reads.append(kwargs)
        return await read(**kwargs)
    monkeypatch.setattr(message_store, "read_active_message_line", observed_read)
    persisted = await service.persist_completed_turn(
        _turn(user_message_id, started_at=user_started_at)
    )
    assert reads == [], "Committing a prepared turn must not scan its segment again"

    assert persisted.committed_event is not None
    history_after_completion = await message_store.read_ui_history(
        workspace_id="ws1", chat_id="chat1"
    )
    completed_at = next(
        line["ts"] for line in reversed(history_after_completion) if line.get("kind") == "turn_meta"
    )
    assert persisted.committed_event["user_message"]["created_at"] == user_started_at
    assert persisted.committed_event["message"]["created_at"] == completed_at

    hydrated_messages = load_for_ui(history_after_completion, chat_id="chat1")
    hydrated_assistant = next(
        message for message in reversed(hydrated_messages) if message["role"] == "assistant"
    )
    assert hydrated_assistant["created_at"] == completed_at


@pytest.mark.asyncio
async def test_persist_stopped_turn_marks_user_stopped(persistence_context):
    service, lifecycle, message_store, _meta_store, user_message_id = persistence_context

    await service.persist_stopped_turn(
        _turn(user_message_id, final_content="partial", content_parts=[])
    )

    assert lifecycle.state == ChatLifecycleState.IDLE
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert assistant["content"] == "partial"
    assert assistant["finish_reason"] == "user_stopped"


@pytest.mark.asyncio
async def test_a_turn_the_app_stopped_keeps_that_reason(persistence_context):
    service, _lifecycle, message_store, _meta_store, user_message_id = persistence_context

    turn = _turn(user_message_id, final_content="partial", content_parts=[])
    await service.persist_stopped_turn(turn.model_copy(update={"finish_reason": "interrupted"}))

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["finish_reason"] == "interrupted"


@pytest.mark.asyncio
async def test_persist_stopped_turn_seals_dangling_tool_calls(persistence_context):
    """A turn stopped while WAITING_FOR_APPROVAL leaves the pydantic-ai history
    ending in a ModelResponse whose deferred tool call never got a return.
    Persisting that verbatim would ship an unmatched tool_use to the model on
    the next turn (provider 400). The persisted history must be sealed."""
    service, _lifecycle, message_store, _meta_store, user_message_id = persistence_context

    dangling = [
        ModelResponse(
            parts=[
                TextPart(content="Let me run that."),
                ToolCallPart(
                    tool_name="run_shell",
                    args={"cmd": "ls"},
                    tool_call_id="call-1",
                ),
            ]
        )
    ]

    await service.persist_stopped_turn(
        _turn(user_message_id, model_messages=dangling, final_content="")
    )

    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")

    call_ids = {
        part.tool_call_id
        for msg in history
        if isinstance(msg, ModelResponse)
        for part in msg.parts
        if isinstance(part, ToolCallPart)
    }
    return_ids = {
        part.tool_call_id
        for msg in history
        if isinstance(msg, ModelRequest)
        for part in msg.parts
        if isinstance(part, ToolReturnPart)
    }
    # Every tool_use must have a matching tool_result — no danglers survive.
    assert call_ids, "expected the tool call to be preserved in history"
    assert call_ids <= return_ids, f"unmatched tool_use in history: {call_ids - return_ids}"


@pytest.mark.asyncio
async def test_persistence_failure_moves_lifecycle_to_error(
    persistence_context,
    monkeypatch: pytest.MonkeyPatch,
):
    service, lifecycle, message_store, _meta_store, user_message_id = persistence_context

    async def fail_append_turn_meta(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(message_store, "append_turn_meta", fail_append_turn_meta)

    with pytest.raises(OSError, match="disk full"):
        await service.persist_completed_turn(_turn(user_message_id))

    assert lifecycle.state == ChatLifecycleState.ERROR


@pytest.mark.asyncio
async def test_model_only_event_survives_compaction_and_regeneration(persistence_context):
    service, _lifecycle, messages, _meta, _user_id = persistence_context
    xml = '<runtime_context kind="task_notification" version="1"><task id="bg_1" /></runtime_context>'
    metadata = {"kind": "task_notification", "event_id": "event-1", "audience": "model", "summary": "Build completed."}
    prepared = await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt=xml,
                                          mode="append", parent_message_id=None, runtime_event=metadata)
    await messages.rotate_segment(workspace_id="ws1", chat_id="chat1", summary="Prior work.",
                                  tokens_summarized=100, carry_message_id=prepared.user_message_id)
    regenerated = await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt=None,
                                             mode="regenerate", parent_message_id=prepared.user_message_id)
    record = load_for_ui(await messages.read_ui_history(workspace_id="ws1", chat_id="chat1"), chat_id="chat1")[-1]
    assert record["role"] == "status"
    assert record["content"] == "Build completed."
    persisted = await service.persist_completed_turn(_turn(regenerated.user_message_id, effective_prompt=xml,
                                                        runtime_event=regenerated.runtime_event))
    assert persisted.committed_event["user_message"]["role"] == "status"
    assert xml not in str(persisted.committed_event)
    with pytest.raises(ValueError, match="runtime event"):
        await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt="edited event",
                                   mode="edit", parent_message_id=regenerated.user_message_id)


@pytest.mark.asyncio
async def test_a_regenerated_scheduled_run_is_still_the_tasks_and_an_edit_is_not(persistence_context):
    """Regenerating replays the task's instructions, so their notice stays;
    an edited prompt is the user's own words, written now."""
    service, _lifecycle, _messages, _meta, _user_id = persistence_context
    task = {"id": "task_1", "title": "MR queue", "schedule": "Weekdays at 09:30"}

    def told_its_a_task(prepared) -> bool:
        return any(
            'scheduled task "MR queue"' in str(part.content)
            for message in prepared.message_history
            for part in message.parts
        )

    run = await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt="List my open merge requests.",
                                     mode="append", parent_message_id=None, scheduled_task=task)
    regenerated = await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt=None,
                                             mode="regenerate", parent_message_id=run.user_message_id)
    edited = await service.prepare_turn(workspace_id="ws1", chat_id="chat1", prompt="Only the ones I authored.",
                                        mode="edit", parent_message_id=regenerated.user_message_id)

    assert told_its_a_task(run)
    assert told_its_a_task(regenerated)
    assert not told_its_a_task(edited)


@pytest.mark.asyncio
async def test_wakeup_commits_the_same_readable_marker_as_reload(persistence_context):
    service, _lifecycle, messages, _meta, _user_id = persistence_context
    xml = '<runtime_context kind="steering_wakeup" version="1"><info>Internal continuation</info></runtime_context>'
    event = {"kind": "steering_wakeup", "event_id": "wake-1", "audience": "model",
             "summary": "Resumed automatically after a task update."}
    prepared = await service.prepare_turn(
        workspace_id="ws1", chat_id="chat1", prompt=xml,
        mode="append", parent_message_id=None, runtime_event=event,
    )
    persisted = await service.persist_completed_turn(_turn(
        prepared.user_message_id, effective_prompt=xml, runtime_event=event,
    ))

    marker = persisted.committed_event.get("user_message")
    assert marker is not None
    assert marker["role"] == "status"
    assert marker["content"] == "Resumed automatically after a task update."
    assert xml not in str(persisted.committed_event)
    reloaded = load_for_ui(await messages.read_ui_history(workspace_id="ws1", chat_id="chat1"), chat_id="chat1")
    assert len([record for record in reloaded if record["message_id"] == prepared.user_message_id]) == 1
    assert next(record for record in reloaded if record["message_id"] == prepared.user_message_id)["content"] == marker["content"]
