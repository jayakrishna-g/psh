"""Steer now refuses, while the user waits, what the run would reject later."""

from __future__ import annotations

import json

import pytest
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from pydantic_ai.models.function import DeltaToolCall
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.test_parallel_chat_admission import (
    _seed_chats,
    _use_model,
    admission_manager,  # noqa: F401
)
from tests.integration.test_steering import gated_command
from tests.integration.test_task_wakeup import eventually


@pytest.mark.parametrize(
    "case,reason",
    [
        ("missing_token", "scratchpad_reference_not_in_prompt"),
        ("abandoned", "scratchpad_reference_missing"),
        ("claimed_elsewhere", "scratchpad_reference_missing"),
        ("unknown_draft", "scratchpad_unavailable"),
        ("valid", None),
    ],
)
async def test_steer_now_rejects_doomed_attachments_and_keeps_the_prompt_queued(
    admission_manager,  # noqa: F811 - shared production-manager fixture
    seeded,
    tmp_path,
    monkeypatch,
    case,
    reason,
):
    from local_runtime.scratchpad.schema import ScratchRefInput, ScratchType

    manager = admission_manager
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory))
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["steer-check", "other-chat"], ["steer-ws", "steer-ws"])
    gate, entered = tmp_path / "gate", tmp_path / "entered"
    requests = []

    async def chunks():
        yield b"attachment"

    draft = await manager.scratchpad.create_draft("steer-ws", draft_id="draft_steercheck1")
    item = await manager.scratchpad.stage_local(
        "steer-ws", draft.draft_id, upload_id="upload_steercheck1",
        scratch_type=ScratchType.FILE, display_name="input.txt", media_type="text/plain",
        chunks=chunks(),
    )
    refs = [{"scratch_type": "file", "ref_id": item.ref_id}]
    prompt = f"Inspect {item.token}"
    draft_id = draft.draft_id
    if case == "missing_token":
        prompt = "Inspect the attachment"
    elif case == "abandoned":
        await manager.scratchpad.abandon("steer-ws", draft.draft_id, item.ref_id)
    elif case == "claimed_elsewhere":
        ref_inputs = [ScratchRefInput.model_validate(ref) for ref in refs]
        await manager.scratchpad.claim(
            draft.draft_id, "steer-ws", "other-chat", ref_inputs,
            user_message_id="usr_other_claim", submission_id="sub_other_claim_input",
        )
        await manager.scratchpad.finalize_claim(
            draft.draft_id, "steer-ws", "other-chat", ref_inputs,
            user_message_id="usr_other_claim", submission_id="sub_other_claim_input",
        )
    elif case == "unknown_draft":
        draft_id = "draft_steercheckmissing"

    async def respond(messages, info):
        requests.append(messages)
        if len(requests) == 1:
            yield {0: DeltaToolCall(name="execute", json_args=json.dumps({
                "command": gated_command(gate, entered),
            }), tool_call_id="steer-check-tool")}
        else:
            yield "Done."

    _use_model(manager, monkeypatch, respond)
    try:
        await server._submit_prompt("client", PromptMessage(chat_id="steer-check", prompt="work"))
        await eventually(entered.exists)
        ack = await server._submit_prompt("client", PromptMessage(
            chat_id="steer-check", prompt=prompt, enqueue=True,
            scratch_draft_id=draft_id, scratch_refs=refs,
        ))
        queue_id = ack.queue_item.queue_id
        result = await server.steer_queued_prompt("steer-check", queue_id)
        if reason is None:
            assert result == {"steered": True}
            assert await server.prompt_queue_store.list("steer-check") == []
        else:
            assert result["steered"] is False
            assert result["reason"] == reason
            assert result["error"], "a readable reason accompanies the code"
            queued = await server.prompt_queue_store.list("steer-check")
            assert [entry.queue_id for entry in queued] == [queue_id], "the prompt stays queued"
            assert await manager.steering_queue.list("steer-check") == []
            # Nothing was reserved by the check itself.
            assert manager.scratchpad.manifests.list_all_claim_transactions() == []
        # Steering a prompt that is no longer queued says so.
        if reason is None:
            assert await server.steer_queued_prompt("steer-check", queue_id) == {
                "steered": True
            }, "a retried, already-applied Steer now stays successful"
        assert await server.steer_queued_prompt("steer-check", "q_missing") == {
            "steered": False, "reason": "not_queued",
        }
    finally:
        gate.touch()
        await eventually(lambda: "steer-check" not in server._active_chats)
        await server.close()


async def test_steer_now_rejects_raw_images_with_a_reason(
    admission_manager,  # noqa: F811
    seeded,
    tmp_path,
    monkeypatch,
):
    from local_runtime.chat.steering import steer_refusal
    from cairnly_sdk.client.ws_protocol import QueuedPrompt

    item = QueuedPrompt(
        queue_id="q_images", chat_id="chat", prompt="Look at this",
        image_urls=["https://example.invalid/a.png"], created_at="2026-10-08T00:00:00Z",
    )
    reason, message = await steer_refusal(item, scratchpad=None, workspace_id="ws")
    assert reason == "images_need_scratchpad"
    assert "Scratchpad" in message
    plain = item.model_copy(update={"image_urls": []})
    assert await steer_refusal(plain, scratchpad=None, workspace_id="ws") is None
    attached = plain.model_copy(update={"scratch_refs": [{"scratch_type": "file", "ref_id": "ref_x"}]})
    assert (await steer_refusal(attached, scratchpad=None, workspace_id="ws"))[0] == "scratchpad_unavailable"


async def test_the_steer_check_never_waits_on_an_upload_or_writes_a_manifest(
    admission_manager,  # noqa: F811
    seeded,
    tmp_path,
):
    import asyncio

    from local_runtime.scratchpad.schema import ScratchRefInput, ScratchType

    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["check-chat"], ["check-ws"])

    async def chunks():
        yield b"attachment"

    draft = await manager.scratchpad.create_draft("check-ws", draft_id="draft_checkonly1")
    item = await manager.scratchpad.stage_local(
        "check-ws", draft.draft_id, upload_id="upload_checkonly1",
        scratch_type=ScratchType.FILE, display_name="input.txt", media_type="text/plain",
        chunks=chunks(),
    )
    refs = [ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=item.ref_id)]
    root = manager.scratchpad.manifests.data_root
    before = {path: path.stat().st_mtime_ns for path in root.rglob("*") if path.is_file()}
    # An upload holds the draft's lock; the check must not wait for it.
    async with manager.scratchpad.manifests.lock_draft_upload("check-ws", draft.draft_id):
        await asyncio.wait_for(
            manager.scratchpad.check_claimable("check-ws", draft.draft_id, "check-chat", refs), 2,
        )
    after = {path: path.stat().st_mtime_ns for path in root.rglob("*") if path.is_file()}
    assert {path: stamp for path, stamp in after.items() if path in before} == before
    assert manager.scratchpad.manifests.list_all_claim_transactions() == []


async def test_a_pending_claim_and_an_unexpected_failure_both_refuse_steering(
    admission_manager,  # noqa: F811
    seeded,
    tmp_path,
):
    from local_runtime.chat.steering import steer_refusal
    from local_runtime.scratchpad.schema import ScratchRefInput, ScratchType
    from cairnly_sdk.client.ws_protocol import QueuedPrompt

    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["pending-chat", "other-pending"], ["pending-ws", "pending-ws"])

    async def chunks():
        yield b"attachment"

    draft = await manager.scratchpad.create_draft("pending-ws", draft_id="draft_pendingone")
    item = await manager.scratchpad.stage_local(
        "pending-ws", draft.draft_id, upload_id="upload_pendingone",
        scratch_type=ScratchType.FILE, display_name="input.txt", media_type="text/plain",
        chunks=chunks(),
    )
    refs = [ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=item.ref_id)]
    # Another Chat's claim is reserved but not yet finalized.
    await manager.scratchpad.claim(
        draft.draft_id, "pending-ws", "other-pending", refs,
        user_message_id="usr_pending_other", submission_id="sub_pending_other_input",
    )
    queued = QueuedPrompt(
        queue_id="q_pending", chat_id="pending-chat", prompt=f"Inspect {item.token}",
        scratch_draft_id=draft.draft_id, scratch_refs=[ref.model_dump() for ref in refs],
        created_at="2026-10-09T00:00:00Z",
    )
    reason, _ = await steer_refusal(
        queued, scratchpad=manager.scratchpad, workspace_id="pending-ws", chat_id="pending-chat",
    )
    assert reason == "scratchpad_reference_missing"

    class Broken:
        async def check_claimable(self, *args):
            raise OSError("manifest unreadable")

    reason, message = await steer_refusal(
        queued, scratchpad=Broken(), workspace_id="pending-ws", chat_id="pending-chat",
    )
    assert reason == "scratchpad_unavailable"
    assert "attachments" in message
