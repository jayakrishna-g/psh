"""UI history windows: the newest turns of a chat, and the turns before a cursor.

A window must give exactly the records the whole history ends with, so a
client can open a long chat from its newest turns and page back as the reader
scrolls up.
"""

from __future__ import annotations

import asyncio
import dataclasses
import typing
from pathlib import Path
from typing import Any

import orjson
import pytest
from local_runtime.chat.http_router import _records_from_lines
from local_runtime.persistence.chat import message_store as message_store_module
from local_runtime.persistence.chat import message_store_reads as message_store_reads_module
from local_runtime.persistence.chat.history_codec import bare_model_line, load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.chat.ui_index import (
    bare_line_head,
    build_ui_index,
    build_ui_index_step,
    ui_index_path,
)
from local_runtime.persistence.chat.ui_window import HistoryCursor, StaleHistoryCursor
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from pydantic_ai import messages as model_messages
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
        session.add(WorkspaceModel(id="ws1", workspace_root="/tmp/ws1", client_context={}))
        await session.flush()
        session.add(ChatModel(id="chat1", user_id="user1", workspace_id="ws1", title="Test"))
        await session.commit()
    try:
        yield MessageStore(data_root=tmp_path, sessionmaker=sessionmaker)
    finally:
        await engine.dispose()


async def _turn(store: MessageStore, n: int, *, ui: dict[str, Any] | None = None) -> str:
    """A user prompt, a tool round with a large result, the reply and its turn_meta."""
    user_id = await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content=f"prompt {n}", ui_meta=ui,
    )
    ids = await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelResponse(parts=[ToolCallPart(tool_name="read", args={"path": f"f{n}"}, tool_call_id=f"c{n}")]),
            ModelRequest(parts=[ToolReturnPart(tool_name="read", content="x" * 5000, tool_call_id=f"c{n}")]),
            ModelResponse(parts=[TextPart(content=f"answer {n}")]),
        ],
    )
    await store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm",
        committed_msg_id=ids[-1],
        ui_meta={"content": f"answer {n}", "content_parts": [{"type": "text", "text": f"answer {n}"}]},
    )
    return user_id


async def _stopped_reply(store: MessageStore, text: str) -> str:
    """A reply the user stopped; returns its record id, which a resume continues."""
    ids = await store.append_model_messages(
        workspace_id="ws1", chat_id="chat1", messages=[ModelResponse(parts=[TextPart(content=text or "...")])],
    )
    await store.append_turn_meta(
        workspace_id="ws1", chat_id="chat1", mode="append", llm_id="llm", committed_msg_id=ids[-1],
        ui_meta={"content": text, "finish_reason": "stopped"},
    )
    return ids[-1]


async def _records(store: MessageStore, **kwargs: Any) -> tuple[list[dict[str, Any]], str | None]:
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", **kwargs)
    records = [record.model_dump(mode="json") for record in _records_from_lines(window.lines, chat_id="chat1")]
    return records, window.before.encode() if window.before is not None else None


async def _full(store: MessageStore) -> list[dict[str, Any]]:
    lines = await store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    return [record.model_dump(mode="json") for record in _records_from_lines(lines, chat_id="chat1")]


def _join(older: list[dict[str, Any]], newer: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Older records before newer ones, keeping only the newest plan per slug."""
    slugs = {record["metadata"].get("slug") for record in newer if record["role"] == "plan"}
    return [record for record in older if not (record["role"] == "plan" and record["metadata"].get("slug") in slugs)] + newer


def _split_carried(records: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """A window's carried plans (ahead of its first turn) and its turns."""
    count = 0
    while count < len(records) and records[count]["role"] == "plan":
        count += 1
    return records[:count], records[count:]


def _newest_plans(records: list[dict[str, Any]], *, besides: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The newest plan record per slug in ``records``, for slugs ``besides`` does not save again."""
    taken = {record["metadata"].get("slug") for record in besides if record["role"] == "plan"}
    newest: dict[Any, dict[str, Any]] = {}
    for record in records:
        slug = record["metadata"].get("slug") if record["role"] == "plan" else None
        if record["role"] == "plan" and slug not in taken:
            newest.pop(slug, None)
            newest[slug] = record
    return list(newest.values())


def _same_history(joined: list[dict[str, Any]], full: list[dict[str, Any]]) -> None:
    """Joined windows hold the whole history: its turns in order, and its newest plan per slug."""
    turns = [record for record in joined if record["role"] != "plan"]
    assert turns == [record for record in full if record["role"] != "plan"]
    by_slug = lambda records: {record["metadata"].get("slug"): record for record in records if record["role"] == "plan"}  # noqa: E731
    assert by_slug(joined) == by_slug(full)


async def _long_chat(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    for n in range(3):
        await _turn(store, n)
    await store.append_plan_saved(workspace_id="ws1", chat_id="chat1", slug="p", name="Plan", content="v1")
    await _turn(store, 3)
    carried = await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="carried prompt")
    await store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="earlier turns", tokens_summarized=10,
        carry_message_id=carried,
    )
    stopped = await _stopped_reply(store, "")
    # Resume the stopped turn; the reader steers it while it runs. Its
    # record replaces the stopped one, so no window may start inside it.
    await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content="continue", ui_meta={"continues": stopped},
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelResponse(parts=[ToolCallPart(tool_name="read", args={}, tool_call_id="r1")]),
            ModelRequest(
                parts=[
                    ToolReturnPart(tool_name="read", content="done", tool_call_id="r1"),
                    UserPromptPart(content="also do this"),
                ],
                metadata={"runtime_steering": {"event_id": "steer_1", "record": {
                    "message_id": "steer_1", "role": "user", "content": "also do this",
                }}},
            ),
            ModelResponse(parts=[TextPart(content="steered")]),
        ],
    )
    await store.append_turn_meta(
        workspace_id="ws1", chat_id="chat1", mode="continue", llm_id="llm",
        ui_meta={"content": "resumed", "content_parts": [{"type": "text", "text": "resumed"}]},
    )
    await store.append_plan_saved(workspace_id="ws1", chat_id="chat1", slug="p", name="Plan", content="v2")
    for n in range(5, 9):
        await _turn(store, n)
    # The newest turn stopped and is being resumed: its record names the
    # resume, which no window may start at.
    await store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="prompt 9")
    stopped = await _stopped_reply(store, "partial")
    await store.append_user_turn(
        workspace_id="ws1", chat_id="chat1", content="continue", ui_meta={"continues": stopped},
    )
    await store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[ToolCallPart(tool_name="read", args={}, tool_call_id="r9")])],
    )


async def test_every_window_is_the_tail_of_the_whole_history(store: MessageStore) -> None:
    await _long_chat(store)
    full = await _full(store)
    assert len(full) > 10
    previous = 0
    carried_some = False
    for turns in range(1, 15):
        records, before = await _records(store, turns=turns)
        if before is None:
            assert records == full
            continue
        # The turns are the end of the whole history, led by the newest
        # plans saved before them (the Plan panel reads the newest plan).
        carried, own = _split_carried(records)
        assert own == full[len(full) - len(own):]
        assert carried == _newest_plans(full[: len(full) - len(own)], besides=own)
        carried_some = carried_some or bool(carried)
        assert len(own) >= previous
        previous = len(own)
    assert carried_some
    assert (await _records(store, turns=None))[0] == full


async def test_paging_back_rebuilds_the_whole_history(store: MessageStore) -> None:
    await _long_chat(store)
    full = await _full(store)
    for turns in (1, 2, 3):
        joined, before = await _records(store, turns=turns)
        while before is not None:
            page, before = await _records(store, turns=turns, before=before)
            joined = _join(page, joined)
        _same_history(joined, full)


async def test_an_opening_window_carries_the_newest_plans_saved_before_it(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    await store.append_plan_saved(workspace_id="ws1", chat_id="chat1", slug="p", name="P", content="p v1")
    await store.append_plan_saved(workspace_id="ws1", chat_id="chat1", slug="q", name="Q", content="q v1")
    await _turn(store, 1)
    await store.append_plan_saved(workspace_id="ws1", chat_id="chat1", slug="p", name="P", content="p v2")
    for n in range(2, 6):
        await _turn(store, n)

    async def opening() -> list[tuple[str, str]]:
        records, before = await _records(store, turns=1)
        assert before is not None
        carried, _ = _split_carried(records)
        return [(record["metadata"]["slug"], record["content"]) for record in carried]

    assert await opening() == [("q", "q v1"), ("p", "p v2")]
    await _index_all(store, tmp_path)
    assert await opening() == [("q", "q v1"), ("p", "p v2")]
    # A page further back carries nothing: the opening window already did.
    records, before = await _records(store, turns=1)
    page, _ = await _records(store, turns=1, before=before)
    assert page[0]["role"] == "user"


async def test_window_skips_decoding_tool_rounds(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=1)
    tool_return = window.lines[2]
    assert tool_return["kind"] == "model_message"
    assert tool_return["payload"] == {"parts": []}
    # The reply's text is still read (load_for_ui falls back to it).
    assert window.lines[3]["payload"]["parts"][0]["content"] == "answer 0"


async def test_torn_last_line_is_left_out_like_the_full_read(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    with segment_path(tmp_path, "ws1", "chat1", 0).open("ab") as fh:
        fh.write(b'{"kind":"model_message","id":"msg_torn","ts":"2026-01-01T00:00:00Z","payload":{"parts":[')
    full = await _full(store)
    records, before = await _records(store, turns=5)
    assert records == full
    assert before is None


async def test_cursor_goes_stale_when_the_history_is_rewritten(store: MessageStore) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    first = await _turn(store, 0)
    del first
    second = await _turn(store, 1)
    await _turn(store, 2)
    _, before = await _records(store, turns=1)
    assert before is not None
    # Appending keeps the cursor valid.
    await _turn(store, 3)
    page, _ = await _records(store, turns=1, before=before)
    assert page[0]["content"] == "prompt 1"
    # Editing from an earlier turn rewrites the segment under it.
    await store.truncate_from_message(workspace_id="ws1", chat_id="chat1", message_id=second)
    with pytest.raises(StaleHistoryCursor):
        await _records(store, turns=1, before=before)


@pytest.mark.parametrize("cursor", ["", "nope", "0:x:msg", "-1:0:msg", "0:0:", "9:0:msg"])
async def test_malformed_or_unknown_cursors_are_stale(store: MessageStore, cursor: str) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    with pytest.raises(StaleHistoryCursor):
        await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=1, before=cursor)


def test_cursor_round_trips() -> None:
    cursor = HistoryCursor(seq=3, offset=1024, line_id="msg_abc")
    assert HistoryCursor.decode(cursor.encode()) == cursor


async def _index_all(store: MessageStore, tmp_path: Path) -> None:
    for segment in await store.list_segments(chat_id="chat1"):
        assert build_ui_index(segment_path(tmp_path, "ws1", "chat1", int(segment.seq)))


async def test_indexed_reads_give_the_scanned_windows(store: MessageStore, tmp_path: Path) -> None:
    await _long_chat(store)
    scanned = [await _records(store, turns=turns) for turns in range(1, 15)]
    await _index_all(store, tmp_path)
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=3)
    assert window.unindexed == ()
    assert [await _records(store, turns=turns) for turns in range(1, 15)] == scanned
    full = await _full(store)
    joined, before = await _records(store, turns=2)
    while before is not None:
        page, before = await _records(store, turns=2, before=before)
        joined = _join(page, joined)
    _same_history(joined, full)


async def test_index_follows_appends_and_is_dropped_by_a_rewrite(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    second = await _turn(store, 1)
    await _index_all(store, tmp_path)
    segment = segment_path(tmp_path, "ws1", "chat1", 0)

    await _turn(store, 2)
    records, _ = await _records(store, turns=1)
    assert records[0]["content"] == "prompt 2"
    assert orjson.loads(ui_index_path(segment).read_bytes())["end"] == segment.stat().st_size

    # An edit rewrites the segment: its old index no longer describes it.
    await store.truncate_from_message(workspace_id="ws1", chat_id="chat1", message_id=second)
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=5)
    assert window.unindexed == (segment,)
    assert (await _records(store, turns=5))[0] == await _full(store)


async def test_index_leaves_a_torn_tail_to_the_scan(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    await _index_all(store, tmp_path)
    with segment_path(tmp_path, "ws1", "chat1", 0).open("ab") as fh:
        fh.write(b'{"kind":"model_message","id":"msg_torn","ts":"2026-01-01T00:00:00Z","payload":{"parts":[')
    assert (await _records(store, turns=5))[0] == await _full(store)


async def test_a_scanned_segment_is_indexed_after_the_read(
    store: MessageStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(message_store_reads_module, "_INDEX_DELAY_S", 0)
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    segment = segment_path(tmp_path, "ws1", "chat1", 0)
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=1)
    assert window.unindexed == (segment,)
    await asyncio.gather(*store._index_tasks)
    assert ui_index_path(segment).exists()
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=1)
    assert window.unindexed == ()


async def test_an_index_built_in_steps_matches_one_built_at_once(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    for n in range(3):
        await _turn(store, n)
    segment = segment_path(tmp_path, "ws1", "chat1", 0)

    build, finished = build_ui_index_step(segment, None, budget=256)
    steps = 1
    # Lines appended between steps are taken in by the later steps.
    await _turn(store, 3)
    while not finished:
        build, finished = build_ui_index_step(segment, build, budget=256)
        steps += 1
    assert build is not None and steps > 3
    stepped = ui_index_path(segment).read_bytes()
    assert orjson.loads(stepped)["end"] == segment.stat().st_size
    assert build_ui_index(segment)
    assert ui_index_path(segment).read_bytes() == stepped
    window = await store.read_ui_window(workspace_id="ws1", chat_id="chat1", turns=2)
    assert window.unindexed == ()
    assert (await _records(store, turns=4))[0] == await _full(store)


async def test_a_rewrite_between_index_steps_abandons_the_build(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    second = await _turn(store, 1)
    await _turn(store, 2)
    segment = segment_path(tmp_path, "ws1", "chat1", 0)
    build, finished = build_ui_index_step(segment, None, budget=256)
    assert build is not None and not finished

    await store.truncate_from_message(workspace_id="ws1", chat_id="chat1", message_id=second)
    await _turn(store, 3)
    assert build_ui_index_step(segment, build, budget=256) == (None, True)
    assert not ui_index_path(segment).exists()


async def test_deleting_a_chat_removes_its_ui_index(store: MessageStore, tmp_path: Path) -> None:
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    await _turn(store, 0)
    segment = segment_path(tmp_path, "ws1", "chat1", 0)
    assert build_ui_index(segment)
    await store.delete_chat(workspace_id="ws1", chat_id="chat1")
    assert not ui_index_path(segment).exists()
    assert not segment.parent.exists()


def _part_types(union: Any) -> list[type]:
    """The concrete part classes of a pydantic-ai part union."""
    found: list[type] = []
    for arg in typing.get_args(union):
        found.extend([arg] if isinstance(arg, type) else _part_types(arg))
    return found


def _sample_part(cls: type, speaker: str) -> Any:
    """An instance of ``cls`` with text wherever it takes a required string."""
    hints = typing.get_type_hints(cls)
    values: dict[str, Any] = {}
    for field in dataclasses.fields(cls):
        if not field.init or field.default is not dataclasses.MISSING or field.default_factory is not dataclasses.MISSING:
            continue
        hint = hints[field.name]
        origin = typing.get_origin(hint) or hint
        if hint is str or str in typing.get_args(hint):
            values[field.name] = "sample"
        elif origin is list:
            values[field.name] = ["sample"]
        elif origin is dict:
            values[field.name] = {}
        else:
            values[field.name] = None
    if "speaker" in {field.name for field in dataclasses.fields(cls)}:
        values["speaker"] = speaker
    return cls(**values)


_MODEL_LINE_SAMPLES = [
    pytest.param(model_messages.ModelRequest(parts=[_sample_part(cls, "user")]), id=f"request-{cls.__name__}")
    for cls in _part_types(model_messages.ModelRequestPart)
] + [
    pytest.param(model_messages.ModelResponse(parts=[_sample_part(cls, "assistant")]), id=f"response-{cls.__name__}")
    for cls in _part_types(model_messages.ModelResponsePart)
]


@pytest.mark.parametrize("message", _MODEL_LINE_SAMPLES)
def test_a_model_line_the_index_skips_reads_as_its_bare_form(message: Any) -> None:
    """Every part pydantic-ai can store either carries a UI marker or adds nothing to the records.

    Readers skip decoding a compact model line without UI_MODEL_LINE_MARKERS
    and use bare_model_line instead. A part the projection reads but the
    markers miss would make a window differ from the whole history; this
    covers every part type of the installed pydantic-ai, new ones included.
    """
    prompt = {
        "kind": "model_message", "id": "msg_prompt", "ts": "2026-01-01T00:00:00Z",
        "payload": message_store_module._dump_messages([ModelRequest(parts=[UserPromptPart(content="hi")])])[0],
    }
    line = {
        "kind": "model_message", "id": "msg_part", "ts": "2026-01-01T00:00:01Z",
        "payload": message_store_module._dump_messages([message])[0],
    }
    raw = orjson.dumps(line)
    if bare_line_head(raw, 0, len(raw)) is None:
        return  # decoded in full, like the whole-history read
    assert load_for_ui([prompt, line], chat_id="chat1") == load_for_ui(
        [prompt, bare_model_line("msg_part", "2026-01-01T00:00:01Z")], chat_id="chat1",
    )
