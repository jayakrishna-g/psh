"""MessageStore — JSONL segment writer/reader + chat_segment index.

Covers native pydantic-ai ``ModelMessage`` round-trip via
``ModelMessagesTypeAdapter`` and the agent-view / UI-view divergence
after a compaction rotation.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.persistence.chat.history_codec import TurnContext, load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    chat_submission_ledger_path,
    segment_filename,
    segment_path,
)
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)


@pytest.fixture
async def store(tmp_path: Path) -> MessageStore:
    engine = await create_engine(tmp_path / "index.db")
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

    try:
        yield MessageStore(data_root=tmp_path, sessionmaker=sessionmaker)
    finally:
        await engine.dispose()


def _text_response(content: str) -> ModelResponse:
    return ModelResponse(parts=[TextPart(content=content)])


def _scratch_ref(
    *, ref_id: str = "ref_12345678", display_name: str = "report.pdf"
) -> dict[str, object]:
    return {
        "type": "scratch_ref",
        "scratch_type": "file",
        "ref_id": ref_id,
        "token": f"scratch:file:{ref_id}",
        "provider_id": "local",
        "display_name": display_name,
        "target": {
            "kind": "local_content",
            "content_id": "sha256:" + ("a" * 64),
            "media_type": "application/pdf",
            "size_bytes": 42,
            "sha256": "a" * 64,
        },
        "order": 0,
        "annotation": None,
    }


async def test_pending_approval_sidecar_round_trip(store: MessageStore) -> None:
    from local_runtime.schemas.storage import PendingApproval

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    assert await store.read_pending_approval(workspace_id="ws1", chat_id="chat1") is None

    pending = PendingApproval(
        request_id="req-1",
        wire_tool_calls=[{"tool_call_id": "call-1", "tool_name": "write_file"}],
        deferred_messages=store.dump_messages([_text_response("stub")]),
        user_message_id="msg_u",
        user_content_parts=[
            {
                "type": "scratch_ref",
                "scratch_type": "file",
                "ref_id": "ref_12345678",
                "token": "scratch:file:ref_12345678",
            }
        ],
    )
    await store.write_pending_approval(workspace_id="ws1", chat_id="chat1", pending=pending)

    loaded = await store.read_pending_approval(workspace_id="ws1", chat_id="chat1")
    assert loaded is not None
    assert loaded.request_id == "req-1"
    assert loaded.user_message_id == "msg_u"
    assert loaded.user_content_parts == pending.user_content_parts
    # deferred_messages survive the JSON round-trip and decode back.
    decoded = store.load_messages(loaded.deferred_messages)
    assert isinstance(decoded[0], ModelResponse)

    # Locatable by request_id via the filesystem scan (reconnect path).
    found = store.find_pending_approval("req-1")
    assert found == ("ws1", "chat1", loaded)
    assert store.find_pending_approval("nope") is None

    await store.clear_pending_approval(workspace_id="ws1", chat_id="chat1")
    assert await store.read_pending_approval(workspace_id="ws1", chat_id="chat1") is None
    assert store.find_pending_approval("req-1") is None


async def test_init_chat_creates_folder_and_segment_row(
    store: MessageStore, tmp_path: Path
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")

    folder = chat_dir(tmp_path, "ws1", "chat1")
    assert folder.exists()
    assert (folder / segment_filename(0)).exists()

    segments = await store.list_segments(chat_id="chat1")
    assert [s.seq for s in segments] == [0]
    assert segments[0].first_line_kind == "turn_meta"
    assert segments[0].is_active == 1
    assert segments[0].context_info["tokens"] == 0
    assert segments[0].context_info["source"] == "initial"


async def test_init_chat_is_idempotent(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    assert len(await store.list_segments(chat_id="chat1")) == 1


async def test_append_user_turn_roundtrips_via_adapter(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    msg_id = await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content="hello world"
    )
    assert msg_id.startswith("msg_")

    history = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(history) == 1
    msg = history[0]
    assert isinstance(msg, ModelRequest)
    assert isinstance(msg.parts[-1], UserPromptPart)
    assert msg.parts[-1].content == "hello world"


async def test_append_user_turn_metadata_roundtrips_to_ui(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="continue from an integration",
        ui_meta={"queue_id": "external:om_123"},
    )

    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )

    assert records[0]["metadata"] == {"queue_id": "external:om_123"}


async def test_submission_lookup_survives_as_durable_idempotency_record(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="review",
        message_id="msg_submission",
        ui_meta={
            "submission_id": "sub_1234567890abcdef",
            "submission_payload_hash": "a" * 64,
        },
    )

    assert await store.find_submission(
        workspace_id="ws1",
        chat_id="chat1",
        submission_id="sub_1234567890abcdef",
    ) == ("msg_submission", "a" * 64)


async def test_submission_lookup_survives_edit_history_replacement(
    store: MessageStore,
    tmp_path: Path,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="original",
        message_id="msg_original",
        ui_meta={
            "submission_id": "sub_1234567890abcdef",
            "submission_payload_hash": "a" * 64,
        },
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[_text_response("answer")],
    )

    await store.replace_user_turn_from_message(
        workspace_id="ws1",
        chat_id="chat1",
        target_message_id="msg_original",
        message_id="msg_edited",
        content="edited",
        ui_meta={
            "submission_id": "sub_fedcba0987654321",
            "submission_payload_hash": "b" * 64,
        },
    )

    assert chat_submission_ledger_path(tmp_path, "ws1", "chat1").is_file()
    assert await store.find_submission(
        workspace_id="ws1",
        chat_id="chat1",
        submission_id="sub_1234567890abcdef",
    ) == ("msg_original", "a" * 64)
    assert await store.has_message_id("ws1", "chat1", "msg_original") is True


async def test_append_model_messages_roundtrip(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="ping")
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[_text_response("pong")],
    )
    history = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(history) == 2
    assert isinstance(history[0], ModelRequest)
    assert isinstance(history[1], ModelResponse)
    assert history[1].parts[0].content == "pong"


async def test_rotate_segment_surfaces_synthetic_summary_to_agent(
    store: MessageStore, tmp_path: Path
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old turn")

    new_seq = await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="the user asked about X; we concluded Y",
        tokens_summarized=42,
    )
    assert new_seq == 1
    assert segment_path(tmp_path, "ws1", "chat1", 1).exists()

    # Agent view = latest segment only; summary surfaces as a synthetic
    # ModelRequest so the model has context continuity.
    agent = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(agent) == 1
    assert isinstance(agent[0], ModelRequest)
    summary_part = agent[0].parts[0]
    assert isinstance(summary_part, UserPromptPart)
    assert "the user asked about X; we concluded Y" in summary_part.content


async def test_rotate_segment_carried_context_reaches_agent_but_not_ui_card(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old turn")

    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="we planned the release",
        tokens_summarized=42,
        carried_context="Todo list (still in effect):\n1. [*] [t1] Ship it",
    )

    agent = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    content = agent[0].parts[0].content
    # In the compaction block, after the summary.
    assert content.startswith('<runtime_context kind="compaction" version="1">')
    assert content.index("<summary>we planned the release</summary>") < content.index(
        "<carried_context>Todo list (still in effect):\n1. [*] [t1] Ship it</carried_context>"
    )
    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    card = next(r for r in records if r["metadata"] and r["metadata"].get("kind") == "compaction")
    assert card["metadata"]["summary"] == "we planned the release"
    assert "Ship it" not in card["content"]

async def test_fingerprinted_rotation_keeps_a_racing_write_outside_its_fingerprints(
    store: MessageStore,
) -> None:
    """A write issued while the rotation holds the chat lock lands after both
    fingerprints, so the caller can tell it apart from its own rotation."""
    import asyncio

    from local_runtime.persistence.chat.request_recovery import (
        conversation_revision,
        history_revision,
    )

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old turn")
    initial = await conversation_revision(store, "ws1", "chat1")
    racing: list[asyncio.Task] = []
    loop = asyncio.get_running_loop()

    def fingerprint(lines):
        if not racing:  # Lock held, rotation not yet written.
            loop.call_soon_threadsafe(lambda: racing.append(asyncio.create_task(store.append_plan_saved(
                workspace_id="ws1", chat_id="chat1", slug="other", name="Other",
                content="Written elsewhere",
            ))))
        return history_revision(lines)

    rotation = await store.rotate_segment_fingerprinted(
        fingerprint=fingerprint, workspace_id="ws1", chat_id="chat1",
        summary="summary", tokens_summarized=1,
    )
    await racing[0]

    assert rotation.seq == 1
    assert rotation.before == initial
    assert rotation.after not in {initial, await conversation_revision(store, "ws1", "chat1")}
    lines = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert [line["kind"] for line in lines if line["_segment_seq"] == 1][-1] == "plan_saved"


async def test_post_compaction_reload_repairs_partial_multi_tool_round_in_call_order(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old turn")
    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="the earlier tool work is complete",
        tokens_summarized=42,
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelResponse(
                parts=[
                    ToolCallPart(
                        tool_call_id="call-1",
                        tool_name="first_tool",
                        args={"value": 1},
                    ),
                    ToolCallPart(
                        tool_call_id="call-2",
                        tool_name="second_tool",
                        args={"value": 2},
                    ),
                ]
            ),
            ModelRequest(
                parts=[
                    ToolReturnPart(
                        tool_call_id="call-1",
                        tool_name="first_tool",
                        content="completed",
                    )
                ]
            ),
        ],
    )

    history = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")

    assert len(history) == 3
    assert isinstance(history[0], ModelRequest)
    assert isinstance(history[0].parts[0], UserPromptPart)
    assert "the earlier tool work is complete" in history[0].parts[0].content
    assert isinstance(history[1], ModelResponse)
    assert isinstance(history[2], ModelRequest)
    returns = [part for part in history[2].parts if isinstance(part, ToolReturnPart)]
    assert [part.tool_call_id for part in returns] == ["call-1", "call-2"]
    assert returns[0].content == "completed"
    assert returns[1].outcome == "denied"


async def test_compaction_carries_only_trusted_refs_that_survive_summary_and_fork(
    store: MessageStore,
) -> None:
    scratch_ref = _scratch_ref()
    token = str(scratch_ref["token"])
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content=f"Review {token}",
        ui_meta={"scratch_refs": [scratch_ref]},
    )

    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary=f"The report remains available as {token}.",
        tokens_summarized=10,
    )

    assert await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="chat1") == [
        scratch_ref
    ]
    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["role"] == "system"
    assert records[-1]["content_parts"] == [scratch_ref]

    # A second rotation proves compaction metadata is itself a trusted source.
    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary=f"Continue using {token}.",
        tokens_summarized=5,
    )
    assert await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="chat1") == [
        scratch_ref
    ]

    fork_point = await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="Continue",
    )
    async with store._sessionmaker() as session:  # noqa: SLF001
        session.add(
            ChatModel(
                id="compaction-fork",
                user_id="user1",
                workspace_id="ws1",
                title="Compaction fork",
            )
        )
        await session.commit()
    await store.init_chat(workspace_id="ws1", chat_id="compaction-fork")
    await store.fork_segments(
        workspace_id="ws1",
        source_chat_id="chat1",
        target_chat_id="compaction-fork",
        fork_at_message_id=fork_point,
    )
    assert await store.read_active_scratch_ref_parts(
        workspace_id="ws1", chat_id="compaction-fork"
    ) == [scratch_ref]


async def test_compaction_does_not_promote_prefix_or_unstructured_tokens(
    store: MessageStore,
) -> None:
    scratch_ref = _scratch_ref()
    token = str(scratch_ref["token"])
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content=f"Review {token}",
        ui_meta={"scratch_refs": [scratch_ref]},
    )

    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary=(
            f"A longer ID-like prefix {token}evil is not the same reference; "
            "scratch:file:ref_manual9999 was manually typed."
        ),
        tokens_summarized=10,
    )

    assert await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="chat1") == []
    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["content_parts"] is None


async def test_valid_but_stale_user_sidecar_is_not_branch_reachable(
    store: MessageStore,
) -> None:
    scratch_ref = _scratch_ref()
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="The attachment token is no longer present.",
        ui_meta={"scratch_refs": [scratch_ref]},
    )

    assert (
        await store.read_active_scratch_ref_parts(
            workspace_id="ws1",
            chat_id="chat1",
        )
        == []
    )
    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["content_parts"] is None


async def test_rotate_segment_moves_active_user_turn_and_context(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old turn")
    active_id = await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content="active prompt"
    )

    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="old turn summary",
        tokens_summarized=99,
        context_info={
            "tokens": 55,
            "context_window": 32000,
            "llm_id": "llm-x",
            "harness_mode": "edit",
            "source": "reactive_compaction",
            "updated_at": "2026-05-07T00:00:00Z",
        },
        carry_message_id=active_id,
    )

    segments = await store.list_segments(chat_id="chat1")
    assert [(segment.seq, segment.is_active) for segment in segments] == [(0, 0), (1, 1)]
    assert await store.latest_segment_seq(chat_id="chat1") == 1

    agent = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    # The summary and the carried prompt load as one request: adjacent
    # requests merge, as pydantic-ai merges them when a run starts.
    assert len(agent) == 1
    assert isinstance(agent[0], ModelRequest)
    assert "old turn summary" in agent[0].parts[0].content
    assert agent[0].parts[-1].content == "active prompt"

    ui = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    active_prompts = [
        line
        for line in ui
        if line["kind"] == "model_message"
        and line["payload"]["parts"][0].get("content") == "active prompt"
    ]
    assert len(active_prompts) == 1
    assert active_prompts[0]["_segment_seq"] == 1

    context = await store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["tokens"] == 55
    assert context["context_window"] == 32000
    assert context["source"] == "reactive_compaction"


@pytest.mark.parametrize("failure", ["write", "commit", "commit_ack"])
async def test_compaction_failure_preserves_prompt_and_retry_has_one_copy(
    store: MessageStore, tmp_path: Path, monkeypatch, failure: str,
) -> None:
    from sqlalchemy.ext.asyncio import AsyncSession

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    active_id = await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content="keep the active prompt",
    )
    old_file = segment_path(tmp_path, "ws1", "chat1", 0)
    original = old_file.read_bytes()
    original_commit = AsyncSession.commit

    async def commit(session):
        if failure == "commit_ack":
            await original_commit(session)
        raise OSError("injected commit failure")

    def wrap_write(fn):
        def write(path, rows):
            if path.name == "segment-001.jsonl":
                raise OSError("injected write failure")
            return fn(path, rows)
        return write

    with monkeypatch.context() as patch:
        if failure == "write":
            patch.setattr(store, "_write_lines", wrap_write(store._write_lines))
            patch.setattr(store, "_replace_lines", wrap_write(store._replace_lines))
        else:
            patch.setattr(AsyncSession, "commit", commit)
        with pytest.raises(OSError, match="injected"):
            await store.rotate_segment(
                workspace_id="ws1", chat_id="chat1", summary="summary",
                tokens_summarized=5, carry_message_id=active_id,
            )

    assert old_file.read_bytes() == original
    # Use a fresh store to prove recovery is driven by files/index, not cache.
    restarted = MessageStore(data_root=tmp_path, sessionmaker=store._sessionmaker)
    ui = await restarted.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert len([line for line in ui if line.get("id") == active_id]) == 1
    agent = await restarted.read_agent_history(workspace_id="ws1", chat_id="chat1")
    prompts = [part.content for message in agent for part in message.parts]
    assert prompts[-1] == "keep the active prompt"
    assert prompts.count("keep the active prompt") == 1

    await restarted.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="retry summary",
        tokens_summarized=5, carry_message_id=active_id,
    )
    ui = await restarted.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert len([line for line in ui if line.get("id") == active_id]) == 1
    latest = await restarted.read_agent_history(workspace_id="ws1", chat_id="chat1")
    # One request: the summary, then the carried prompt.
    assert len(latest) == 1
    assert latest[0].parts[0].content.startswith('<runtime_context kind="compaction" version="1">')
    assert "<summary>retry summary</summary>" in latest[0].parts[0].content
    assert latest[-1].parts[-1].content == "keep the active prompt"


@pytest.mark.parametrize("operation", ["edit", "truncate"])
async def test_edit_after_compaction_does_not_resurrect_retained_prompt(
    store: MessageStore, tmp_path: Path, operation: str,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    active_id = await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old")
    old_file = segment_path(tmp_path, "ws1", "chat1", 0)
    original = old_file.read_bytes()
    await store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="summary",
        tokens_summarized=5, carry_message_id=active_id,
    )
    prepared = await store.prepare_fork_segments(
        workspace_id="ws1", source_chat_id="chat1", target_chat_id="fork-active",
        fork_at_message_id=active_id,
    )
    assert prepared.segments[-1].seq == 1
    if operation == "edit":
        await store.replace_user_turn_from_message(
            workspace_id="ws1", chat_id="chat1", target_message_id=active_id,
            message_id="edited", content="new",
        )
    else:
        await store.truncate_from_message(
            workspace_id="ws1", chat_id="chat1", message_id=active_id,
        )
    assert old_file.read_bytes() == original
    ui = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert [line["id"] for line in ui if line.get("kind") == "model_message"] == (
        ["edited"] if operation == "edit" else []
    )
    with pytest.raises(KeyError):
        await store.prepare_fork_segments(
            workspace_id="ws1", source_chat_id="chat1", target_chat_id="fork-old",
            fork_at_message_id=active_id,
        )


async def test_post_turn_rotation_keeps_refresh_history_and_active_summary(
    store: MessageStore,
    tmp_path: Path,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="large prompt")
    model_ids = await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[_text_response("final answer")],
    )
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm-x",
        committed_msg_id=model_ids[-1],
        ui_meta={
            "content": "final answer",
            "content_parts": [{"type": "text", "text": "final answer"}],
        },
    )

    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="large prompt and final answer were summarized",
        tokens_summarized=3,
        context_info={
            "tokens": 321,
            "context_window": 32000,
            "llm_id": "llm-x",
            "harness_mode": "edit",
            "source": "post_turn_preflight",
            "updated_at": "2026-05-07T00:00:00Z",
        },
    )

    segments = await store.list_segments(chat_id="chat1")
    assert [segment.seq for segment in segments] == [0, 1]
    assert [segment.is_active for segment in segments] == [0, 1]
    assert await store.latest_segment_seq(chat_id="chat1") == 1
    assert segment_path(tmp_path, "ws1", "chat1", 1).exists()

    agent = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(agent) == 1
    assert isinstance(agent[0], ModelRequest)
    assert "large prompt and final answer" in agent[0].parts[0].content

    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert [(record["role"], record["content"]) for record in records] == [
        ("user", "large prompt"),
        ("assistant", "final answer"),
        ("system", "[compacted] large prompt and final answer were summarized"),
    ]

    context = await store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["tokens"] == 321
    assert context["source"] == "post_turn_preflight"


async def test_update_latest_segment_context_replaces_active_context(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")

    context = await store.update_latest_segment_context(
        chat_id="chat1",
        tokens=1234,
        context_window=32000,
        llm_id="llm-x",
        harness_mode="edit",
        source="usage",
    )

    assert context is not None
    assert context["tokens"] == 1234
    assert context["context_window"] == 32000
    assert context["llm_id"] == "llm-x"
    latest = await store.latest_segment_context_info(chat_id="chat1")
    assert latest == context


async def test_the_context_breakdown_outlives_updates_that_carry_none(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    breakdown = {"calibration": 1.2, "system_prompt": 9_000, "system_tools": 12_000}

    await store.update_latest_segment_context(
        chat_id="chat1", tokens=40_000, context_window=1_000_000, llm_id="llm-x",
        harness_mode="edit", source="post_turn_history", breakdown=breakdown,
    )
    # A live usage event, as the capability reports it, carries no breakdown.
    await store.update_latest_segment_context(
        chat_id="chat1", tokens=41_000, context_window=1_000_000, llm_id="llm-x",
        harness_mode="edit", source="pydantic_summarization",
    )

    latest = await store.latest_segment_context_info(chat_id="chat1")
    assert latest is not None
    assert latest["tokens"] == 41_000
    assert latest["breakdown"] == breakdown


async def test_usage_context_does_not_overwrite_summarization_context(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")

    authoritative = await store.update_latest_segment_context(
        chat_id="chat1",
        tokens=622,
        context_window=32000,
        llm_id="llm-x",
        harness_mode="edit",
        source="pydantic_summarization",
    )
    overwritten = await store.update_latest_segment_context(
        chat_id="chat1",
        tokens=127000,
        context_window=32000,
        llm_id="llm-x",
        harness_mode="edit",
        source="usage_boundary",
    )

    assert overwritten == authoritative
    latest = await store.latest_segment_context_info(chat_id="chat1")
    assert latest == authoritative
    assert latest["tokens"] == 622
    assert latest["source"] == "pydantic_summarization"


async def test_zero_context_does_not_overwrite_active_context(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")

    existing = await store.update_latest_segment_context(
        chat_id="chat1",
        tokens=1255,
        context_window=32000,
        llm_id="llm-x",
        harness_mode="edit",
        source="pydantic_summarization",
    )
    overwritten = await store.update_latest_segment_context(
        chat_id="chat1",
        tokens=0,
        context_window=32000,
        llm_id="llm-x",
        harness_mode="edit",
        source="pydantic_summarization",
    )

    assert overwritten == existing
    latest = await store.latest_segment_context_info(chat_id="chat1")
    assert latest == existing
    assert latest["tokens"] == 1255


async def test_ui_view_includes_all_segments_with_markers(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="pre-compaction")
    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="chat1",
        summary="so far...",
        tokens_summarized=10,
    )
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="post-compaction")

    ui = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    kinds = [line["kind"] for line in ui]
    assert kinds == ["model_message", "compaction", "model_message"]
    assert ui[0]["_segment_seq"] == 0
    assert ui[1]["_segment_seq"] == 1
    assert ui[1]["_segment_is_active"] is True
    assert ui[2]["_segment_seq"] == 1
    # Payload preserved for both segments' model_message lines.
    assert ui[0]["payload"]["parts"][0]["content"] == "pre-compaction"
    assert ui[2]["payload"]["parts"][0]["content"] == "post-compaction"
    records = load_for_ui(ui, chat_id="chat1")
    compaction = next(record for record in records if record["role"] == "system")
    assert compaction["metadata"]["segment_seq"] == 1
    assert compaction["metadata"]["segment_is_active"] is True


async def test_turn_meta_is_written_but_ignored_by_agent(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="edit",
        llm_id="openai/gpt-4.1",
        capabilities=["TodoCapability"],
    )
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="hi")

    agent = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    # turn_meta stays out of the agent view — only the user turn comes through.
    assert len(agent) == 1
    assert isinstance(agent[0], ModelRequest)

    ui = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    kinds = [line["kind"] for line in ui]
    assert kinds == ["turn_meta", "model_message"]


async def test_reader_skips_partial_trailing_line(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="good line")
    seg0 = segment_path(tmp_path, "ws1", "chat1", 0)
    with seg0.open("a", encoding="utf-8") as fh:
        fh.write('{"kind":"model_message","id":"msg_p')  # crash mid-write

    history = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(history) == 1
    assert history[0].parts[-1].content == "good line"


async def test_append_without_init_raises(store: MessageStore) -> None:
    with pytest.raises(RuntimeError, match="No segments"):
        await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="oops")


async def test_delete_chat_clears_files_and_index(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="doomed")
    await store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="x", tokens_summarized=1
    )
    await store.delete_chat(workspace_id="ws1", chat_id="chat1")

    folder = chat_dir(tmp_path, "ws1", "chat1")
    if folder.exists():
        assert not list(folder.glob("segment-*.jsonl"))
    assert await store.list_segments(chat_id="chat1") == []


async def test_truncate_from_message_inclusive_drops_target(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    first_id = await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="one")
    second_id = await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="two")
    dropped = await store.truncate_from_message(
        workspace_id="ws1",
        chat_id="chat1",
        message_id=second_id,
        inclusive=True,
    )
    assert len(dropped) == 1
    assert store.extract_user_prompt_content(dropped[0]) == "two"

    remaining = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(remaining) == 1
    assert remaining[0].parts[-1].content == "one"
    _ = first_id  # quiet unused


async def test_truncate_from_message_exclusive_keeps_target(
    store: MessageStore,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    first_id = await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="keep")
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[_text_response("discard")],
    )
    dropped = await store.truncate_from_message(
        workspace_id="ws1",
        chat_id="chat1",
        message_id=first_id,
        inclusive=False,
    )
    assert len(dropped) == 1
    assert dropped[0]["payload"]["parts"][0]["content"] == "discard"

    remaining = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(remaining) == 1
    assert remaining[0].parts[-1].content == "keep"


async def test_truncate_from_missing_message_raises(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    with pytest.raises(KeyError):
        await store.truncate_from_message(
            workspace_id="ws1",
            chat_id="chat1",
            message_id="msg_missing",
        )


async def test_extract_user_prompt_content() -> None:
    line = {"payload": {"parts": [{"part_kind": "user-prompt", "content": "hello"}]}}
    assert MessageStore.extract_user_prompt_content(line) == "hello"
    assert MessageStore.extract_user_prompt_content({"payload": {"parts": []}}) is None


async def test_fork_segments_copies_through_fork_point(store: MessageStore, tmp_path: Path) -> None:
    from local_runtime.persistence.sql.models import ChatModel

    async with store._sessionmaker() as session:  # noqa: SLF001
        session.add(ChatModel(id="source", user_id="user1", workspace_id="ws1", title="Src"))
        session.add(ChatModel(id="target", user_id="user1", workspace_id="ws1", title="Fork"))
        await session.commit()

    await store.init_chat(workspace_id="ws1", chat_id="source")
    first = await store.append_user_turn(
        workspace_id="ws1", chat_id="source", content="pre-compaction user"
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="source",
        messages=[_text_response("pre-compaction model")],
    )
    await store.rotate_segment(
        workspace_id="ws1",
        chat_id="source",
        summary="summary text",
        tokens_summarized=10,
    )
    fork_at = await store.append_user_turn(
        workspace_id="ws1", chat_id="source", content="fork target"
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="source",
        messages=[_text_response("post-fork response")],
    )

    await store.init_chat(workspace_id="ws1", chat_id="target")
    await store.fork_segments(
        workspace_id="ws1",
        source_chat_id="source",
        target_chat_id="target",
        fork_at_message_id=fork_at,
    )

    segments = await store.list_segments(chat_id="target")
    assert [s.seq for s in segments] == [0, 1]
    assert [s.is_active for s in segments] == [0, 1]
    assert await store.latest_segment_seq(chat_id="target") == 1

    ui = await store.read_ui_history(workspace_id="ws1", chat_id="target")
    kinds = [line["kind"] for line in ui]
    # seg-000 pre-compaction turn + response; seg-001 compaction + fork user turn
    assert kinds == ["model_message", "model_message", "compaction", "model_message"]
    # The fork target's content is preserved.
    assert ui[-1]["payload"]["parts"][0]["content"] == "fork target"
    # The post-fork response did NOT get copied.
    contents = [
        line.get("payload", {}).get("parts", [{}])[0].get("content", "")
        for line in ui
        if line["kind"] == "model_message"
    ]
    assert "post-fork response" not in contents
    _ = first


async def test_fork_segments_raises_when_message_missing(
    store: MessageStore,
) -> None:
    from local_runtime.persistence.sql.models import ChatModel

    async with store._sessionmaker() as session:  # noqa: SLF001
        session.add(ChatModel(id="source", user_id="user1", workspace_id="ws1", title="Src"))
        session.add(ChatModel(id="target", user_id="user1", workspace_id="ws1", title="Fork"))
        await session.commit()

    await store.init_chat(workspace_id="ws1", chat_id="source")
    await store.append_user_turn(workspace_id="ws1", chat_id="source", content="only msg")
    await store.init_chat(workspace_id="ws1", chat_id="target")

    with pytest.raises(KeyError):
        await store.fork_segments(
            workspace_id="ws1",
            source_chat_id="source",
            target_chat_id="target",
            fork_at_message_id="msg_missing",
        )


async def test_assistant_fork_carries_published_ref_turn_meta_only_at_assistant(
    store: MessageStore,
) -> None:
    from local_runtime.persistence.sql.models import ChatModel

    async with store._sessionmaker() as session:  # noqa: SLF001
        for chat_id in ("source-output", "target-assistant", "target-user"):
            session.add(
                ChatModel(
                    id=chat_id,
                    user_id="user1",
                    workspace_id="ws1",
                    title=chat_id,
                )
            )
        await session.commit()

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
        "order": 1,
        "annotation": None,
    }
    await store.init_chat(workspace_id="ws1", chat_id="source-output")
    user_id = await store.append_user_turn(
        workspace_id="ws1",
        chat_id="source-output",
        content="create output",
    )
    [assistant_id] = await store.append_model_messages(
        workspace_id="ws1",
        chat_id="source-output",
        messages=[_text_response("done")],
    )
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="source-output",
        mode="append",
        llm_id="llm-x",
        committed_msg_id=assistant_id,
        ui_meta={"content": "done", "content_parts": [published]},
    )

    await store.init_chat(workspace_id="ws1", chat_id="target-assistant")
    await store.fork_segments(
        workspace_id="ws1",
        source_chat_id="source-output",
        target_chat_id="target-assistant",
        fork_at_message_id=assistant_id,
    )
    assert await store.read_active_scratch_ref_parts(
        workspace_id="ws1",
        chat_id="target-assistant",
    ) == [published]
    assistant_records = load_for_ui(
        await store.read_ui_history(
            workspace_id="ws1",
            chat_id="target-assistant",
        ),
        chat_id="target-assistant",
    )
    assert assistant_records[-1]["content_parts"] == [published]

    await store.init_chat(workspace_id="ws1", chat_id="target-user")
    await store.fork_segments(
        workspace_id="ws1",
        source_chat_id="source-output",
        target_chat_id="target-user",
        fork_at_message_id=user_id,
    )
    assert (
        await store.read_active_scratch_ref_parts(
            workspace_id="ws1",
            chat_id="target-user",
        )
        == []
    )


async def test_ui_meta_lives_on_turn_meta_not_per_message(store: MessageStore) -> None:
    """ui_meta is no longer stamped on every model_message line — it lives
    on the per-turn ``turn_meta`` line. This is the bug-fix invariant: a
    multi-message turn produces a single UI summary, not N copies."""
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    msg_ids = await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[_text_response("done")],
    )
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="openai/gpt-4.1",
        harness_mode="edit",
        committed_msg_id=msg_ids[-1],
        ui_meta={"finish_reason": "stop", "model_name": "openai/gpt-4.1"},
    )
    ui = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    # Two raw lines: the model_message (no `ui` dict) and the turn_meta.
    model_lines = [line for line in ui if line["kind"] == "model_message"]
    turn_meta_lines = [line for line in ui if line["kind"] == "turn_meta"]
    assert len(model_lines) == 1
    assert "ui" not in model_lines[0], "model_message lines should be payload-only"
    assert len(turn_meta_lines) == 1
    assert turn_meta_lines[0]["committed_msg_id"] == msg_ids[-1]
    assert turn_meta_lines[0]["ui"]["finish_reason"] == "stop"
    assert turn_meta_lines[0]["ui"]["model_name"] == "openai/gpt-4.1"


@pytest.mark.asyncio
async def test_model_switch_marker_is_idempotent_and_does_not_change_recovery_revision(store):
    from local_runtime.persistence.chat.request_recovery import conversation_revision
    await store.init_chat(workspace_id='ws1', chat_id='chat1')
    before = await conversation_revision(store, 'ws1', 'chat1')
    for _ in range(2):
        await store.append_model_switch(workspace_id='ws1', chat_id='chat1', request_id='request', from_model='private-coding', to_model='private-work')
    assert await conversation_revision(store, 'ws1', 'chat1') == before
    lines = await store.read_ui_history(workspace_id='ws1', chat_id='chat1')
    markers = load_for_ui(lines, chat_id='chat1')
    assert len(markers) == 1
    assert markers[0]['content'] == 'Switched model to private-work'


async def test_batched_steered_inputs_survive_persistence_and_scope_rotation(store):
    from local_runtime.persistence.chat.history_codec import normalize_model_history

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    refs = [_scratch_ref(ref_id="ref_steered1"), _scratch_ref(ref_id="ref_steered2")]
    requests = [
        ModelRequest(
            parts=[UserPromptPart(ref["token"])],
            metadata={"runtime_steering": {
                "event_id": f"steer_{index}", "source": "user",
                "record": {"content_parts": [ref]},
            }},
        )
        for index, ref in enumerate(refs)
    ]
    [active_id] = await store.append_model_messages(
        workspace_id="ws1", chat_id="chat1", messages=normalize_model_history(requests),
    )
    assert await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="chat1") == refs
    await store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="Keep both inputs",
        tokens_summarized=50, carry_message_id=active_id,
    )
    assert await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="chat1") == refs


@pytest.mark.parametrize("merged", [False, True])
@pytest.mark.parametrize("api", ["prepare", "legacy"])
async def test_fork_at_steering_keeps_selected_guidance_and_readable_partial_turn(store, tmp_path, merged, api):
    import json
    from types import SimpleNamespace

    from local_runtime.chat.steering import steering_message
    from local_runtime.harness.auto_review.context import user_prompts_from_run
    from local_runtime.persistence.chat.history_codec import load_for_agent, normalize_model_history

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="Original task")
    await store.append_model_messages(workspace_id="ws1", chat_id="chat1", messages=[ModelResponse(parts=[
        TextPart("Earlier explanation"), ToolCallPart("read_file", {"path": "input.txt"}, "earlier-read"),
    ])])
    selected, later = _scratch_ref(ref_id="ref_selected"), _scratch_ref(ref_id="ref_later123")

    def request(identity, text, refs=()):
        return steering_message(SimpleNamespace(
            id=identity, chat_id="chat1", created_at="2026-10-05T00:00:00Z",
            payload={"steering_source": "user", "prompt": text, "steering_content_parts": list(refs)},
        ))

    messages = [
        ModelRequest(parts=[ToolReturnPart("read_file", "Earlier file contents", "earlier-read")]),
        request("steer_before", "Earlier guidance"),
        request("steer_selected", selected["token"], [selected]),
        request("steer_later", later["token"], [later]),
    ]
    if merged:
        for message in messages[1:]:
            message.metadata["runtime_steering"].pop("prompt_part_count", None)
        messages = normalize_model_history(messages)
    await store.append_model_messages(workspace_id="ws1", chat_id="chat1", messages=[
        *messages, ModelResponse(parts=[TextPart("Drop the final reply")]),
    ])
    before = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    if api == "prepare":
        prepared = await store.prepare_fork_segments(
            workspace_id="ws1", source_chat_id="chat1", target_chat_id="steer-fork", fork_at_message_id="steer_selected",
        )
        assert [ref["ref_id"] for ref in prepared.scratch_refs] == [selected["ref_id"]]
        lines = [json.loads(row) for row in segment_path(tmp_path, "ws1", "steer-fork", 0).read_text().splitlines()]
    else:
        async with store._sessionmaker() as session:
            session.add(ChatModel(id="steer-fork", user_id="user1", workspace_id="ws1", title="Fork"))
            await session.commit()
        await store.init_chat(workspace_id="ws1", chat_id="steer-fork")
        await store.fork_segments(
            workspace_id="ws1", source_chat_id="chat1", target_chat_id="steer-fork", fork_at_message_id="steer_selected",
        )
        lines = await store.read_ui_history(workspace_id="ws1", chat_id="steer-fork")
        assert [ref["ref_id"] for ref in await store.read_active_scratch_ref_parts(workspace_id="ws1", chat_id="steer-fork")] == [selected["ref_id"]]
    assert await store.read_ui_history(workspace_id="ws1", chat_id="chat1") == before
    authorization = user_prompts_from_run(load_for_agent(lines))
    assert {"role": "user", "content": "Earlier guidance"} in authorization
    assert {"role": "user", "content": selected["token"]} in authorization
    assert not any(entry["content"] == later["token"] for entry in authorization)
    records = load_for_ui(lines, chat_id="steer-fork")
    assert any(record["message_id"] == "steer_selected" for record in records)
    assert not any(record["message_id"] == "steer_later" for record in records)
    [partial] = [record for record in records if record["role"] == "assistant"]
    assert partial["content"] == "Earlier explanation"
    assert any(part.get("toolCallId") == "earlier-read" for part in partial["content_parts"])
    assert "Drop the final reply" not in str(records)


async def test_find_steering_event_ids_reports_only_committed_steering(store: MessageStore) -> None:
    from pydantic_ai.messages import UserPromptPart

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="ping")
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelRequest(parts=[UserPromptPart(content="steer once")],
                         metadata={"runtime_steering": {"event_id": "steer-single"}}),
            # Adjacent requests merged into one carry a list of entries.
            ModelRequest(parts=[UserPromptPart(content="merged")], metadata={"runtime_steering": [
                {"event_id": "steer-merged-a"}, {"event_id": "steer-merged-b"},
            ]}),
            _text_response("pong"),
        ],
    )
    found = await store.find_steering_event_ids(
        workspace_id="ws1", chat_id="chat1",
        wanted={"steer-single", "steer-merged-b", "never-delivered"},
    )
    assert found == {"steer-single", "steer-merged-b"}
    assert await store.find_steering_event_ids(workspace_id="ws1", chat_id="chat1", wanted=()) == set()


@pytest.mark.asyncio
async def test_a_turn_stopped_before_any_output_can_be_forked(store: MessageStore) -> None:
    """Such a turn saves no model message: its record carries its turn_meta
    id, and a fork from that record ends with the turn."""
    async with store._sessionmaker() as session:  # noqa: SLF001
        session.add(ChatModel(id="source", user_id="user1", workspace_id="ws1", title="Src"))
        session.add(ChatModel(id="target", user_id="user1", workspace_id="ws1", title="Fork"))
        await session.commit()
    await store.init_chat(workspace_id="ws1", chat_id="source")
    await store.append_user_turn(workspace_id="ws1", chat_id="source", content="refactor auth")
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="source",
        mode="append",
        llm_id="llm-a",
        ui_meta={"finish_reason": "user_stopped", "content": "", "content_parts": []},
    )
    await store.append_user_turn(workspace_id="ws1", chat_id="source", content="later prompt")

    records = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="source"), chat_id="source"
    )
    stopped = next(record for record in records if record["role"] == "assistant")

    await store.init_chat(workspace_id="ws1", chat_id="target")
    await store.fork_segments(
        workspace_id="ws1",
        source_chat_id="source",
        target_chat_id="target",
        fork_at_message_id=stopped["message_id"],
    )

    forked = load_for_ui(
        await store.read_ui_history(workspace_id="ws1", chat_id="target"), chat_id="target"
    )
    assert [(record["role"], record["content"]) for record in forked] == [
        ("user", "refactor auth"),
        ("assistant", ""),
    ]
    assert forked[-1]["finish_reason"] == "user_stopped"


@pytest.mark.asyncio
async def test_a_stopped_turn_is_still_noted_after_its_segment_is_compacted(
    store: MessageStore,
) -> None:
    """A manual /compact (or a post-turn compaction) moves the turn's
    turn_meta into the old segment; the compaction line keeps what the notes
    before the next prompt need."""
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="start the server")
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelResponse(
                parts=[ToolCallPart(tool_name="run_in_background", args={}, tool_call_id="bg-1")]
            ),
            ModelRequest(
                parts=[
                    ToolReturnPart(
                        tool_name="run_in_background", content="shell_id: 1", tool_call_id="bg-1"
                    )
                ]
            ),
        ],
    )
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm-a",
        ui_meta={"finish_reason": "user_stopped", "content": "", "content_parts": []},
        shell_session="shells-1",
    )

    await store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="A server was started.", tokens_summarized=5
    )
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="is it up?")

    history = await store.read_agent_history(
        workspace_id="ws1", chat_id="chat1", current=TurnContext(shell_session="shells-2")
    )
    (request,) = history
    _summary, notes, prompt = [part.content for part in request.parts]
    # One runtime-context block for the boundary, with both notices.
    assert notes.startswith('<runtime_context kind="lifecycle" version="1">')
    assert '<info event="turn_stopped">' in notes
    assert '<info event="session_reset">' in notes
    assert prompt == "is it up?"


async def _max_loop_stall(work) -> float:
    """Run ``work`` while a 5 ms ticker measures the longest event-loop stall."""
    import asyncio
    import time

    worst = 0.0
    done = asyncio.Event()

    async def ticker() -> None:
        nonlocal worst
        last = time.perf_counter()
        while not done.is_set():
            await asyncio.sleep(0.005)
            now = time.perf_counter()
            worst = max(worst, now - last - 0.005)
            last = now

    tick = asyncio.create_task(ticker())
    try:
        await work
    finally:
        done.set()
        await tick
    return worst


async def test_slow_segment_write_does_not_stall_the_event_loop(
    store: MessageStore, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time

    # A Windows fsync plus an antivirus scan, stood in for by a sleep.
    real_write = MessageStore._write_lines

    def slow_write(file: Path, lines: list[dict]) -> None:
        time.sleep(0.3)
        real_write(file, lines)

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    monkeypatch.setattr(MessageStore, "_write_lines", staticmethod(slow_write))

    stall = await _max_loop_stall(
        store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="hello")
    )

    assert stall < 0.1
    history = await store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert history[-1].parts[-1].content == "hello"


async def test_cancelled_append_holds_the_chat_lock_until_its_write_lands(
    store: MessageStore, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import time

    real_write = MessageStore._write_lines
    spans: list[tuple[str, float, float]] = []

    def recorded_write(file: Path, lines: list[dict]) -> None:
        started = time.perf_counter()
        if lines[0]["payload"]["parts"][-1]["content"] == "first":
            time.sleep(0.2)
        real_write(file, lines)
        spans.append((lines[0]["payload"]["parts"][-1]["content"], started, time.perf_counter()))

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    monkeypatch.setattr(MessageStore, "_write_lines", staticmethod(recorded_write))

    first = asyncio.create_task(
        store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="first")
    )
    await asyncio.sleep(0.05)
    first.cancel()
    second = asyncio.create_task(
        store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="second")
    )
    with pytest.raises(asyncio.CancelledError):
        await first
    await second

    assert [name for name, _, _ in spans] == ["first", "second"]
    assert spans[1][1] >= spans[0][2]
    lines = await store.read_active_segment_lines(workspace_id="ws1", chat_id="chat1")
    assert [line["payload"]["parts"][-1]["content"] for line in lines] == ["first", "second"]


async def test_history_revision_is_reused_until_the_history_changes(
    store: MessageStore, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="hello")
    reads: list[str] = []
    segment_views = MessageStore._segment_views

    def counting(self, *args):
        reads.append("read")
        return segment_views(self, *args)

    monkeypatch.setattr(MessageStore, "_segment_views", counting)

    first = await store.history_revision(workspace_id="ws1", chat_id="chat1")
    assert await store.history_revision(workspace_id="ws1", chat_id="chat1") == first
    assert len(reads) == 1

    # A model switch changes the file but is no part of the revision.
    await store.append_model_switch(
        workspace_id="ws1", chat_id="chat1", request_id="r1", from_model="a", to_model="b",
    )
    assert await store.history_revision(workspace_id="ws1", chat_id="chat1") == first
    assert len(reads) == 2

    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="again")
    assert await store.history_revision(workspace_id="ws1", chat_id="chat1") != first
    assert len(reads) == 3


async def test_revision_an_older_runtime_stored_is_compared_its_way(store: MessageStore) -> None:
    from local_runtime.persistence.chat.request_recovery import (
        HISTORY_REVISION_PREFIX,
        _legacy_conversation_revision,
        conversation_revision,
    )

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="hello")

    legacy = await _legacy_conversation_revision(store, "ws1", "chat1")
    assert not legacy.startswith(HISTORY_REVISION_PREFIX)
    assert await conversation_revision(store, "ws1", "chat1", like=legacy) == legacy
    current = await conversation_revision(store, "ws1", "chat1")
    assert current.startswith(HISTORY_REVISION_PREFIX)
    assert await conversation_revision(store, "ws1", "chat1", like=current) == current



@pytest.mark.parametrize("legacy", [False, True])
async def test_compaction_rotation_preserves_checkpoint_revision_format(store: MessageStore, legacy: bool) -> None:
    from local_runtime.persistence.chat.request_recovery import (
        conversation_revision,
        history_revision,
    )

    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="Keep the task")
    hint = "legacy" if legacy else None
    before = await conversation_revision(store, "ws1", "chat1", like=hint)
    rotation = await store.rotate_segment_fingerprinted(
        fingerprint=lambda lines: history_revision(lines, like=before),
        workspace_id="ws1", chat_id="chat1", summary="Earlier work", tokens_summarized=1,
    )
    assert rotation.before == before
    assert rotation.after != before
    assert rotation.after == await conversation_revision(store, "ws1", "chat1", like=before)
    assert rotation.after.startswith("v2:") is not legacy
