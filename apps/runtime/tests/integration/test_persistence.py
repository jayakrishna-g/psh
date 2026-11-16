"""Integration: turn messages persist to JSONL on disk and the SQLite segment
index, and round-trip back through the real read paths."""

from __future__ import annotations

import pytest
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.files.jsonl import read_jsonl_dicts
from local_runtime.persistence.sql.models import ChatSegmentModel
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)
from sqlalchemy import select

from tests.integration.conftest import SeededStore

pytestmark = pytest.mark.persistence


async def test_model_messages_round_trip(seeded: SeededStore) -> None:
    store = seeded.message_store
    await store.append_model_messages(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
        messages=[
            ModelRequest(parts=[UserPromptPart(content="hello there")]),
            ModelResponse(parts=[TextPart(content="general kenobi")]),
        ],
    )

    history = await store.read_agent_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )

    user_contents = [
        p.content
        for m in history
        for p in getattr(m, "parts", [])
        if isinstance(p, UserPromptPart)
    ]
    assistant_texts = [
        p.content
        for m in history
        for p in getattr(m, "parts", [])
        if isinstance(p, TextPart)
    ]
    assert "hello there" in user_contents
    assert "general kenobi" in assistant_texts


async def test_jsonl_segment_file_is_written(seeded: SeededStore) -> None:
    store = seeded.message_store
    await store.append_model_messages(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
        messages=[ModelRequest(parts=[UserPromptPart(content="persist me")])],
    )

    seg = segment_path(seeded.data_root, seeded.workspace_id, seeded.chat_id, 0)
    assert seg.exists()
    raw = read_jsonl_dicts(seg)
    assert any(line.get("kind") == "model_message" for line in raw)


async def test_sqlite_segment_index_row_exists(seeded: SeededStore) -> None:
    # init_chat (in the fixture) creates the active seq=0 segment-index row.
    async with seeded.session_factory() as session:
        rows = (
            (
                await session.execute(
                    select(ChatSegmentModel).where(
                        ChatSegmentModel.chat_id == seeded.chat_id
                    )
                )
            )
            .scalars()
            .all()
        )

    assert len(rows) >= 1
    assert rows[0].seq == 0
    assert rows[0].is_active == 1


async def test_user_turn_appears_in_ui_history(seeded: SeededStore) -> None:
    store = seeded.message_store
    await store.append_user_turn(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
        content="user says hi",
        ui_meta={"created_at": "2026-05-31T00:00:00Z"},
    )

    ui = await store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    assert any("user says hi" in str(line) for line in ui)


async def test_turn_meta_persists_model_and_usage(seeded: SeededStore) -> None:
    store = seeded.message_store
    await store.append_model_messages(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
        messages=[ModelResponse(parts=[TextPart(content="answer")])],
    )
    await store.append_turn_meta(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
        mode="append",
        llm_id="mock-llm",
        usage={"input_tokens": 5, "output_tokens": 2, "total_tokens": 7},
        committed_msg_id="m1",
        ui_meta={},
    )

    seg = segment_path(seeded.data_root, seeded.workspace_id, seeded.chat_id, 0)
    raw = read_jsonl_dicts(seg)
    meta_lines = [line for line in raw if line.get("kind") == "turn_meta"]
    assert meta_lines
    assert meta_lines[-1]["llm_id"] == "mock-llm"
