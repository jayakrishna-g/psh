"""Steering reaches the next model node through a real running tool."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.harness.task_listener import BackgroundTaskListener, TaskWakeup
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from pydantic_ai.messages import ModelRequest, UserPromptPart
from pydantic_ai.models.function import DeltaToolCall
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.test_parallel_chat_admission import (
    _seed_chats,
    _use_model,
    admission_manager,  # noqa: F401
)
from tests.integration.test_task_wakeup import eventually


def gated_command(gate: Path, entered: Path) -> str:
    args = [
        sys.executable,
        "-u",
        "-c",
        f"from pathlib import Path; import time; Path({str(entered)!r}).touch(); "
        f"gate=Path({str(gate)!r}); exec('while not gate.exists(): time.sleep(.01)'); "
        "print('tool finished',flush=True)",
    ]
    return subprocess.list2cmdline(args) if os.name == "nt" else shlex.join(args)


async def test_watcher_steers_next_request_after_tool_without_entering_user_queue(
    admission_manager,  # noqa: F811
    seeded,
    tmp_path,
    monkeypatch,
):
    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager.task_listener = BackgroundTaskListener(server.submit_task_wakeup)
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["steer-chat"], ["steer-workspace"])
    background_gate, tool_gate = tmp_path / "bg-gate", tmp_path / "tool-gate"
    tool_entered = tmp_path / "tool-entered"
    requests = []

    async def respond(messages, info):
        prompts = [
            p.content
            for m in messages
            if isinstance(m, ModelRequest)
            for p in m.parts
            if isinstance(p, UserPromptPart) and isinstance(p.content, str)
        ]
        requests.append(prompts)
        step = len(requests) - 1
        if step in (0, 1, 3):
            name, args = (
                (
                    "run_in_background",
                    {"command": gated_command(background_gate, tmp_path / "bg-entered")},
                )
                if step == 0
                else ("task_listen", {"shell_id": "bg_1"})
                if step == 1
                else ("execute", {"command": gated_command(tool_gate, tool_entered)})
            )
            yield {
                0: DeltaToolCall(
                    name=name, json_args=json.dumps(args), tool_call_id=f"steer-{step}"
                )
            }
        else:
            yield "Finished this request."

    _use_model(manager, monkeypatch, respond)
    try:
        await server._submit_prompt(
            "client", PromptMessage(chat_id="steer-chat", prompt="launch watcher")
        )
        await eventually(lambda: len(requests) == 3 and "steer-chat" not in server._active_chats)
        await server._submit_prompt("client", PromptMessage(chat_id="steer-chat", prompt="do work"))
        await eventually(tool_entered.exists)
        await server._submit_prompt(
            "client", PromptMessage(chat_id="steer-chat", prompt="queued user", enqueue=True)
        )
        background_gate.touch()
        agent = manager.chat_agents.get("steer-chat")
        await eventually(lambda: not agent.background_task_snapshots()[0]["running"])
        await manager._poll_background_counts()
        queued = await server.prompt_queue_store.list("steer-chat")
        assert [item.prompt for item in queued] == ["queued user"]
        assert len(requests) == 4, "Steering must wait for the current tool, without restarting it"
        tool_gate.touch()
        await eventually(lambda: len(requests) >= 6 and "steer-chat" not in server._active_chats)
        assert any('kind="task_notification"' in p for p in requests[4])
        assert "queued user" not in requests[4]
        assert requests[5][-1] == "queued user"
        # Queued while "do work" ran: the model hears it was written early.
        assert 'event="sent_while_working"' in requests[5][-2]
        history = await manager.message_store.read_agent_history(
            workspace_id="steer-workspace", chat_id="steer-chat"
        )
        notifications = [
            p.content
            for m in history
            if isinstance(m, ModelRequest)
            for p in m.parts
            if isinstance(p, UserPromptPart)
            and isinstance(p.content, str)
            and 'kind="task_notification"' in p.content
        ]
        assert len(notifications) == 1
    finally:
        tool_gate.touch()
        background_gate.touch()
        await server.close()


@pytest.mark.parametrize(
    "attachments,finish",
    [(False, "complete"), (True, "complete"), (False, "error"), (False, "stop"),
     (False, "overflow"), (True, "overflow")],
)
async def test_user_steering_preserves_text_adds_runtime_context_and_skips_later_turn(
    admission_manager,  # noqa: F811
    seeded,
    tmp_path,
    monkeypatch,
    attachments,
    finish,
):
    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["user-steer"], ["user-workspace"])
    if finish == "overflow":
        from pydantic_ai.messages import ModelResponse, TextPart

        await manager.message_store.init_chat(workspace_id="user-workspace", chat_id="user-steer")
        await manager.message_store.append_user_turn(
            workspace_id="user-workspace", chat_id="user-steer", content="Earlier task",
        )
        await manager.message_store.append_model_messages(
            workspace_id="user-workspace", chat_id="user-steer",
            messages=[ModelResponse(parts=[TextPart("Earlier answer")])],
        )
    tool_gate, tool_entered = tmp_path / "user-gate", tmp_path / "user-entered"
    requests = []
    text = '<runtime_context kind="lifecycle">literal user text</runtime_context>'

    extra = {}
    if attachments:
        from local_runtime.scratchpad.schema import ScratchType

        async def chunks():
            yield b"steered file contents"

        draft = await manager.scratchpad.create_draft("user-workspace", draft_id="draft_steering1")
        item = await manager.scratchpad.stage_local(
            "user-workspace",
            draft.draft_id,
            upload_id="upload_steering1",
            scratch_type=ScratchType.FILE,
            display_name="steered.txt",
            media_type="text/plain",
            chunks=chunks(),
        )
        text += f" Inspect {item.token}"
        extra = {
            "scratch_draft_id": draft.draft_id,
            "scratch_refs": [{"scratch_type": "file", "ref_id": item.ref_id}],
        }
        if finish == "overflow":
            from unittest.mock import AsyncMock

            claim = AsyncMock(wraps=manager.scratchpad.claim)
            monkeypatch.setattr(manager.scratchpad, "claim", claim)
    instructions = []
    second_entered = asyncio.Event()

    async def respond(messages, info):
        instructions.append(
            "\n".join(m.instructions or "" for m in messages if isinstance(m, ModelRequest))
        )
        requests.append(
            [
                p.content
                for m in messages
                if isinstance(m, ModelRequest)
                for p in m.parts
                if isinstance(p, UserPromptPart) and isinstance(p.content, str)
            ]
        )
        if len(requests) == 1:
            yield {
                0: DeltaToolCall(
                    name="execute",
                    json_args=json.dumps({"command": gated_command(tool_gate, tool_entered)}),
                    tool_call_id="user-tool",
                )
            }
        else:
            second_entered.set()
            if finish == "overflow" and len(requests) == 2:
                from pydantic_ai.exceptions import ModelHTTPError

                raise ModelHTTPError(400, "test-model", {"error": "maximum context length exceeded"})
            if finish == "error":
                raise RuntimeError("controlled failure after steering")
            if finish == "stop":
                yield "Working on steering. "
                await asyncio.Event().wait()
            yield "Followed the steering."

    _use_model(manager, monkeypatch, respond)
    try:
        await server._submit_prompt(
            "client", PromptMessage(chat_id="user-steer", prompt="original task")
        )
        await eventually(tool_entered.exists)
        if finish == "overflow":
            from unittest.mock import AsyncMock

            monkeypatch.setattr(manager.chat_agents.get("user-steer"), "_summarize_history", AsyncMock(
                return_value=([ModelRequest(parts=[UserPromptPart("Earlier task summary")])], "Earlier task summary")
            ))
        ack = await server._submit_prompt(
            "client", PromptMessage(chat_id="user-steer", prompt=text, enqueue=True, **extra)
        )
        assert await server.steer_queued_prompt("other-chat", ack.queue_item.queue_id) == {
            "steered": False
        }
        assert await server.steer_queued_prompt("user-steer", ack.queue_item.queue_id) == {
            "steered": True
        }
        assert await server.prompt_queue_store.list("user-steer") == []
        assert (await manager.steering_queue.list("user-steer"))[0]["prompt"] == text
        tool_gate.touch()
        if finish == "stop":
            await asyncio.wait_for(second_entered.wait(), 5)
            await server.handle_cancel("client", {"chat_id": "user-steer"})
        await eventually(lambda: "user-steer" not in server._active_chats)
        assert len(requests) == (3 if finish == "overflow" else 2), "Steered input must be consumed by the active turn"
        if finish == "overflow":
            assert text in requests[2], "Compaction must preserve the in-flight guidance"
        if attachments:
            assert item.token in instructions[1]
            if finish == "overflow":
                assert item.token in instructions[2], "Compaction must restore the steered input scope"
                assert claim.await_count == 1, "Already claimed inputs must not be claimed again"
            parts = await manager.message_store.read_active_scratch_ref_parts(
                workspace_id="user-workspace", chat_id="user-steer"
            )
            assert [part["ref_id"] for part in parts] == [item.ref_id]
            from local_runtime.scratchpad.schema import ScratchRefInput

            [resolved] = await manager.scratchpad.resolve_chat_refs(
                "user-workspace",
                "user-steer",
                [ScratchRefInput(scratch_type="file", ref_id=item.ref_id)],
            )
            assert resolved.local_path.read_text() == "steered file contents"
        else:
            assert text in requests[1]
        assert any('kind="steering"' in p and 'source="user"' in p for p in requests[1])
        assert await manager.steering_queue.list("user-steer") == []
        ui = load_for_ui(
            await manager.message_store.read_ui_history(
                workspace_id="user-workspace", chat_id="user-steer"
            ),
            chat_id="user-steer",
        )
        steered = [m for m in ui if m["metadata"].get("kind") == "steered"]
        assert len(steered) == 1
        assert steered[0]["content"] == text
        assert await manager.message_store.has_message_id(
            "user-workspace", "user-steer", steered[0]["message_id"]
        )
        assert sum(m["role"] == "assistant" for m in ui) == (2 if finish == "overflow" else 1)
        assert 'kind="steering"' not in str(ui)
    finally:
        tool_gate.touch()
        await server.close()


@pytest.mark.parametrize("failure", ["missing_token", "claim_error", "binding_error", "unavailable", "prepare_error", "finalize_error"])
async def test_bad_steered_attachment_does_not_poison_later_turns(
    admission_manager,  # noqa: F811 - shared production-manager fixture
    seeded,
    tmp_path,
    monkeypatch,
    failure,
):
    from local_runtime.scratchpad.contracts import ScratchpadError
    from local_runtime.scratchpad.schema import ScratchType

    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["bad-steer"], ["bad-workspace"])
    gate, entered = tmp_path / "gate", tmp_path / "entered"
    requests = []

    async def chunks():
        yield b"attachment"

    draft = await manager.scratchpad.create_draft("bad-workspace", draft_id="draft_badsteer1")
    item = await manager.scratchpad.stage_local(
        "bad-workspace", draft.draft_id, upload_id="upload_badsteer1",
        scratch_type=ScratchType.FILE, display_name="input.txt", media_type="text/plain",
        chunks=chunks(),
    )

    async def respond(messages, info):
        requests.append(messages)
        if len(requests) == 1:
            yield {0: DeltaToolCall(name="execute", json_args=json.dumps({
                "command": gated_command(gate, entered),
            }), tool_call_id="bad-steer-tool")}
        else:
            yield "Recovered."

    _use_model(manager, monkeypatch, respond)
    try:
        await server._submit_prompt("client", PromptMessage(chat_id="bad-steer", prompt="work"))
        await eventually(entered.exists)
        await manager.steering_queue.enqueue(PromptMessage(
            chat_id="bad-steer", prompt="Inspect input" if failure == "missing_token" else item.token,
            scratch_draft_id=draft.draft_id,
            scratch_refs=[{"scratch_type": "file", "ref_id": item.ref_id}],
        ), source="user")
        if failure == "prepare_error":
            async def failed_prepare(*args, **kwargs):
                raise OSError("Prepared input write failed")
            monkeypatch.setattr(manager.steering_queue, "prepare_content", failed_prepare)
        elif failure == "finalize_error":
            async def failed_finalize(*args, **kwargs):
                raise OSError("Claim finalization failed")
            monkeypatch.setattr(manager.scratchpad, "finalize_claim", failed_finalize)
        elif failure == "claim_error":
            async def failed_claim(*args, **kwargs):
                raise ScratchpadError("draft_unavailable", "Draft is no longer available", status_code=409)
            monkeypatch.setattr(manager.scratchpad, "claim", failed_claim)
        elif failure == "binding_error":
            bind_chat = manager.scratchpad.bind_chat

            async def failed_binding(workspace_id, chat_id, refs=None):
                if refs and any(ref.ref_id == item.ref_id for ref in refs):
                    raise ScratchpadError("input_unavailable", "Attached input is no longer available", status_code=409)
                return await bind_chat(workspace_id, chat_id, refs)

            monkeypatch.setattr(manager.scratchpad, "bind_chat", failed_binding)
        elif failure == "unavailable":
            manager.chat_agents.get("bad-steer")._scratchpad = None
        await manager.steering_queue.enqueue(PromptMessage(
            chat_id="bad-steer", prompt="Continue the original task",
        ), source="user")
        gate.touch()
        await eventually(lambda: "bad-steer" not in server._active_chats)
        snapshot = await server.stream_store.load("bad-steer")
        assert snapshot.error is None, "Rejecting one input must not fail the original turn"
        assert len(requests) == 2
        assert "Continue the original task" in repr(requests[1])
        records = load_for_ui(await manager.message_store.read_ui_history(
            workspace_id="bad-workspace", chat_id="bad-steer",
        ), chat_id="bad-steer")
        assert any("Could not apply steered message" in r["content"] for r in records)
        assert any(("Inspect input" if failure == "missing_token" else item.token) in r["content"] for r in records)
        assert await manager.steering_queue.list("bad-steer") == []
        assert "bad-steer" not in await manager.steering_queue.pending_chats()
        if failure in {"prepare_error", "finalize_error"}:
            # A rejected input is not accepted Scratchpad ownership. Its bytes
            # stay available and another submission can reserve the same refs.
            assert manager.scratchpad.manifests.list_all_claim_transactions() == []
            from local_runtime.scratchpad.schema import ScratchRefInput

            refs = [ScratchRefInput(scratch_type="file", ref_id=item.ref_id)]
            await manager.scratchpad.claim(
                draft.draft_id, "bad-workspace", "bad-steer", refs,
                user_message_id="usr_retry_steer", submission_id="sub_retry_steering_input",
            )
            await manager.scratchpad.rollback_claim(
                draft.draft_id, "bad-workspace", "bad-steer", refs,
                user_message_id="usr_retry_steer", submission_id="sub_retry_steering_input",
            )
        await server._submit_prompt("client", PromptMessage(chat_id="bad-steer", prompt="try again"))
        await eventually(lambda: "bad-steer" not in server._active_chats)
        assert len(requests) == 3, "Both the original turn and later turns must reach the model"
        assert "Recovered." in str(await manager.message_store.read_ui_history(
            workspace_id="bad-workspace", chat_id="bad-steer",
        ))
    finally:
        gate.touch()
        await server.close()


async def test_steered_workspace_prompt_expands_for_model_and_keeps_user_text(
    admission_manager, seeded, tmp_path, monkeypatch,  # noqa: F811
):
    from local_runtime.harness.auto_review.context import user_prompts_from_run

    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["slash-steer"], ["slash-workspace"])
    prompt_dir = tmp_path / "slash-workspace" / ".cairnly" / "prompts"
    prompt_dir.mkdir(parents=True)
    (prompt_dir / "review-mr.prompt.md").write_text(
        "---\nname: review-mr\ndescription: Review changes\n---\nCheck changes and report defects.\n"
    )
    fifo = SqlitePromptQueueStore(seeded.session_factory)
    item = await fifo.enqueue(PromptMessage(chat_id="slash-steer", prompt="/review-mr focus X"))
    assert await manager.steering_queue.promote("slash-steer", item.queue_id)
    requests = []

    async def respond(messages, info):
        requests.append(messages)
        yield "Reviewed the requested changes."

    _use_model(manager, monkeypatch, respond)
    server = RuntimeSocketIOServer(prompt_queue_store=fifo)
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    try:
        await server._submit_prompt("client", PromptMessage(chat_id="slash-steer", prompt="Continue work"))
        await eventually(lambda: requests and "slash-steer" not in server._active_chats)
        assert "Prompt file: .cairnly/prompts/review-mr.prompt.md" in repr(requests[0])
        assert "Check changes and report defects." in repr(requests[0])
        assert "Additional user input:\\nfocus X" in repr(requests[0])
        history = await manager.message_store.read_agent_history(
            workspace_id="slash-workspace", chat_id="slash-steer",
        )
        assert {"role": "user", "content": "/review-mr focus X"} in user_prompts_from_run(history)
        records = load_for_ui(await manager.message_store.read_ui_history(
            workspace_id="slash-workspace", chat_id="slash-steer",
        ), chat_id="slash-steer")
        assert any(record["role"] == "user" and record["content"] == "/review-mr focus X" for record in records)
        assert await fifo.list("slash-steer") == []
        assert await manager.steering_queue.list("slash-steer") == []
    finally:
        await server.close()


@pytest.mark.parametrize("mode", ["regenerate", "edit", "fork"])
@pytest.mark.parametrize("approval", [False, True])
async def test_retry_and_edit_steering_can_read_attachment_after_optional_approval(
    admission_manager, seeded, tmp_path, monkeypatch, mode, approval,  # noqa: F811
):
    import html
    import re

    from local_runtime.harness.tools.approval import resolve_approval
    from local_runtime.scratchpad.schema import ScratchType
    from pydantic_ai.messages import ToolReturnPart
    from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["retry-steer"], ["retry-workspace"])
    workspace = tmp_path / "retry-workspace"
    (workspace / "input.txt").write_text("Initial context")
    if approval:
        await manager.store.update_chat("retry-steer", "user1", metadata_updates={
            "composer_preferences": {"mode": "edit", "llm_id": "test-model"},
        })
    directory = workspace / ".cairnly" / "prompts"
    directory.mkdir(parents=True)
    (directory / "review-mr.prompt.md").write_text("---\nname: review-mr\n---\nReview the attached file.\n")

    async def chunks():
        yield b"Attachment still readable after retry or edit"

    draft = await manager.scratchpad.create_draft("retry-workspace", draft_id="draft_retry_steering")
    attachment = await manager.scratchpad.stage_local(
        "retry-workspace", draft.draft_id, upload_id="upload_retry_steering",
        scratch_type=ScratchType.FILE, display_name="review.txt", media_type="text/plain", chunks=chunks(),
    )
    raw = f"/review-mr focus X {attachment.token}"
    def tool_id(part):
        return part.get("toolCallId") or part.get("id")

    def part_type(part):
        return part.get("type", "").replace("_", "-")

    fifo = SqlitePromptQueueStore(seeded.session_factory)
    entered, release = asyncio.Event(), asyncio.Event()
    requests, retries, approvals = [], [], []
    retrying = False

    async def respond(messages, info):
        if retrying:
            retries.append(messages)
            if len(retries) == 1:
                instructions = "\n".join(message.instructions or "" for message in messages if isinstance(message, ModelRequest))
                assert attachment.token in instructions, "Retry/edit must restore the attachment binding"
                match = re.search(r"<local_file>([^<]+)</local_file>", instructions)
                assert match is not None
                yield {0: DeltaToolCall(name="read", tool_call_id="read-retried-attachment", json_args=json.dumps({
                    "path": html.unescape(match[1]),
                }))}
            else:
                results = [part.content for message in messages for part in message.parts if isinstance(part, ToolReturnPart) and part.tool_call_id == "read-retried-attachment"]
                assert "Attachment still readable after retry or edit" in repr(results)
                yield "Read the attachment successfully."
            return
        requests.append(messages)
        if len(requests) == 1:
            entered.set()
            await release.wait()
            yield {0: DeltaToolCall(name="read", tool_call_id="initial-read", json_args=json.dumps({"path": "input.txt"}))}
        elif len(requests) == 2 and approval:
            yield {0: DeltaToolCall(name="write", tool_call_id="approved-after-steering", json_args=json.dumps({
                "path": "approved.txt", "content": "once",
            }))}
        else:
            yield "Finished the steered request."

    _use_model(manager, monkeypatch, respond)

    async def first_turn():
        events = []
        async for event in manager.run_prompt("retry-steer", prompt="Begin the task"):
            events.append(event)
            if event.get("type") == "approval_request":
                approvals.append(event)
                resolve_approval(event["request_id"], ApprovalResponseMessage(
                    request_id=event["request_id"], decisions={
                        call["tool_call_id"]: ApprovalDecision(approved=True) for call in event["tool_calls"]
                    },
                ))
        assert not any(event.get("type") == "error" for event in events), events

    first = asyncio.create_task(first_turn())
    server = RuntimeSocketIOServer(prompt_queue_store=fifo)
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    try:
        await asyncio.wait_for(entered.wait(), 10)
        queued = await fifo.enqueue(PromptMessage(
            chat_id="retry-steer", prompt=raw, submission_id="sub_retry_steered_attachment",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[{"scratch_type": "file", "ref_id": attachment.ref_id}],
        ))
        assert await manager.steering_queue.promote("retry-steer", queued.queue_id)
        release.set()
        await asyncio.wait_for(first, 15)
        records = load_for_ui(await manager.message_store.read_ui_history(
            workspace_id="retry-workspace", chat_id="retry-steer",
        ), chat_id="retry-steer")
        [steered] = [record for record in records if record["metadata"].get("kind") == "steered"]
        assert steered["content"] == raw
        assert bool(approvals) == approval
        if approval:
            lines = await manager.message_store.read_ui_history(workspace_id="retry-workspace", chat_id="retry-steer")
            assert any(isinstance((line.get("payload", {}).get("metadata") or {}).get("runtime_steering"), list) for line in lines)
        retrying = True
        replacement = f"/review-mr changed focus {attachment.token}"
        retry_chat = "retry-steer"
        if mode == "fork":
            before = await manager.message_store.read_ui_history(workspace_id="retry-workspace", chat_id="retry-steer")
            forked = await manager.chat_repository.fork_chat("retry-steer", steered["message_id"], user_id="user1")
            retry_chat = forked.chat_id
            fork_lines = await manager.message_store.read_ui_history(workspace_id="retry-workspace", chat_id=retry_chat)
            assert await manager.message_store.read_ui_history(workspace_id="retry-workspace", chat_id="retry-steer") == before
            fork_records = load_for_ui(fork_lines, chat_id=retry_chat)
            assert any(record["content"] == raw for record in fork_records)
            partial = [part for record in fork_records if record["role"] == "assistant" for part in record.get("content_parts") or []]
            assert any(part_type(part) == "tool-call" and tool_id(part) == "initial-read" for part in partial)
            assert not any(tool_id(part) == "approved-after-steering" for part in partial)
        await server._submit_prompt("client", PromptMessage(
            chat_id=retry_chat, mode=mode if mode != "fork" else "append",
            parent_message_id=steered["message_id"] if mode != "fork" else None,
            prompt=replacement if mode == "edit" else "Continue with the attached file" if mode == "fork" else "",
        ))
        await eventually(lambda: retries and retry_chat not in server._active_chats)
        assert len(retries) == 2
        records = load_for_ui(await manager.message_store.read_ui_history(
            workspace_id="retry-workspace", chat_id=retry_chat,
        ), chat_id=retry_chat)
        assert records[-2]["content"] == (replacement if mode == "edit" else "Continue with the attached file" if mode == "fork" else raw)
        assert records[-1]["content"] == "Read the attachment successfully."
        kept = [record for record in records[:-2] if record["role"] == "assistant"]
        assert kept
        partial = kept[-1].get("content_parts") or []
        assert any(part_type(part) == "tool-call" and tool_id(part) == "initial-read" for part in partial)
        assert any(part_type(part) == "tool-result" and tool_id(part) == "initial-read" and "Initial context" in repr(part.get("result", part.get("output"))) for part in partial)
        assert not any(tool_id(part) == "approved-after-steering" for part in partial)
        assert "Finished the steered request." not in str(kept[-1])
    finally:
        release.set()
        if not first.done():
            first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        await server.close()


async def test_pending_system_updates_share_the_next_model_request(
    admission_manager,  # noqa: F811 - shared production-manager fixture
    seeded,
    tmp_path,
    monkeypatch,
):
    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["batch-steer"], ["batch-workspace"])
    gate, entered = tmp_path / "batch-gate", tmp_path / "batch-entered"
    requests = []

    async def respond(messages, info):
        requests.append([
            part.content for message in messages for part in message.parts
            if isinstance(part, UserPromptPart) and isinstance(part.content, str)
        ])
        if len(requests) == 1:
            yield {0: DeltaToolCall(name="execute", json_args=json.dumps({
                "command": gated_command(gate, entered),
            }), tool_call_id="batch-tool")}
        else:
            yield "Handled all three updates."

    _use_model(manager, monkeypatch, respond)
    try:
        await server._submit_prompt("client", PromptMessage(chat_id="batch-steer", prompt="work"))
        await eventually(entered.exists)
        backend = manager.chat_agents.get("batch-steer")._backend
        for shell_id, code in (("bg_1", 0), ("bg_3", 0), ("bg_4", 1)):
            assert await server.submit_task_wakeup(TaskWakeup(
                chat_id="batch-steer", shell_id=shell_id, exit_code=code,
                status="completed" if code == 0 else "failed",
                submission_id=f"sub_batch_notification_{shell_id}", backend=backend,
            ))
        assert len(await manager.steering_queue.list("batch-steer")) == 3
        assert len(requests) == 1, "An active tool must finish before steering"
        gate.touch()
        await eventually(lambda: "batch-steer" not in server._active_chats)
        assert len(requests) == 2, "Three pending updates must share one model request"
        from tests.integration.test_task_wakeup import notification_payload

        updates = [notification_payload(prompt) for prompt in requests[1]
                   if prompt.startswith('<runtime_context kind="task_notification"')]
        assert [update["task_id"] for update in updates] == ["bg_1", "bg_3", "bg_4"]
        assert await manager.steering_queue.list("batch-steer") == []
    finally:
        gate.touch()
        await server.close()
