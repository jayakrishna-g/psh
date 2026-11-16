"""Searching the chat's saved transcript across its segments."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from local_runtime.harness.capabilities.transcript.capability import TRANSCRIPT_INSTRUCTIONS
from local_runtime.harness.capabilities.transcript.search import (
    MAX_READ_CHARS,
    TranscriptQueryError,
    read,
    search,
)
from pydantic_ai.messages import (
    ModelMessagesTypeAdapter,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)


def _line(message, ts: str) -> str:
    payload = ModelMessagesTypeAdapter.dump_python([message], mode="json")[0]
    return json.dumps({"kind": "model_message", "id": "m", "ts": ts, "payload": payload})


@pytest.fixture
def segments(tmp_path: Path) -> list[Path]:
    """Two segments: an old one a compaction replaced, and the current one."""
    old = tmp_path / "segment-000.jsonl"
    huge = "x" * 50_000 + " the server listens on port 8123 " + "y" * 50_000
    old.write_text("\n".join([
        _line(ModelRequest(parts=[UserPromptPart("Start the dev server")]), "2026-10-15T09:00:00+00:00"),
        _line(ModelResponse(parts=[ToolCallPart("execute", {"command": "npm run dev"}, "c1")]), "2026-10-15T09:00:05+00:00"),
        _line(ModelRequest(parts=[ToolReturnPart("execute", huge, "c1")]), "2026-10-15T09:00:09+00:00"),
        _line(ModelResponse(parts=[ToolCallPart("read_file", {"path": "config.toml"}, "c2")]), "2026-10-15T09:00:10+00:00"),
        _line(ModelRequest(parts=[ToolReturnPart("read_file", "port = 9999", "c2")]), "2026-10-15T09:00:11+00:00"),
        _line(ModelResponse(parts=[TextPart("It is up on port 8123.")]), "2026-10-15T09:00:12+00:00"),
    ]) + "\n")
    current = tmp_path / "segment-001.jsonl"
    current.write_text("\n".join([
        json.dumps({"kind": "compaction", "id": "cmp", "ts": "2026-10-15T10:00:00+00:00",
                    "summary": "Started the dev server.", "previous_segment": "segment-000.jsonl"}),
        json.dumps({"kind": "turn_meta", "id": "t", "ts": "2026-10-15T10:00:01+00:00", "ui": {"port": 8123}}),
        _line(ModelRequest(parts=[UserPromptPart("Which PORT was it?")]), "2026-10-15T10:01:00+00:00"),
        _line(ModelResponse(parts=[TextPart("The server for dev work is ready.")]), "2026-10-15T10:01:05+00:00"),
    ]) + "\n")
    return [current, old]  # order of the list does not matter


def _sources(result: str) -> list[str]:
    return [line.split(" · ", 1)[1] for line in result.splitlines()[1::2]]


def test_everything_is_searched_and_the_conversation_ranks_above_tool_output(segments):
    result = search(segments, "port")

    assert result.splitlines()[0] == '3 messages match "port", best first:'
    # The tool result holds the word too, but tool text weighs less.
    assert _sources(result)[-1] == "tool result: execute"
    assert sorted(_sources(result)[:2]) == ["assistant", "user"]
    # The compaction replaced the old turns; their text is still found.
    assert "It is up on port 8123." in result
    assert "tool call: execute" in search(segments, "npm run dev")
    assert "tool call: read_file" in search(segments, "config.toml")
    # The file is still on disk: its old contents are not kept.
    assert search(segments, "9999").startswith("No matches")


def test_scope_conversation_leaves_tool_calls_and_results_out(segments):
    result = search(segments, "port", scope="conversation")

    assert sorted(_sources(result)) == ["assistant", "user"]
    assert "tool call" not in search(segments, "npm run dev", scope="conversation")


def test_messages_holding_the_exact_text_come_first(segments):
    result = search(segments, "the dev server", scope="conversation")

    lines = result.splitlines()
    assert lines[0] == '3 messages match "the dev server"; 2 hold the exact text, best first:'
    assert sorted(_sources(result)[:2]) == ["compaction summary", "user"]
    assert lines[5].startswith("[1:4:0:0]") and lines[6] == "  The server for dev work is ready."


def test_a_search_matches_text_not_json(segments):
    assert search(segments, "kind").startswith("No matches")
    assert search(segments, "part_kind").startswith("No matches")


def test_a_match_in_a_huge_tool_result_comes_back_as_a_snippet(segments):
    result = search(segments, "listens on port", scope="all")

    snippet = result.splitlines()[2]
    assert len(snippet) < 400
    assert snippet.strip().startswith("…") and snippet.endswith("…")
    assert "the server listens on port 8123" in snippet


def test_read_pages_through_a_long_result_from_a_ref(segments):
    ref = search(segments, "listens on port", scope="all").splitlines()[1].split("]")[0].lstrip("[")

    page = read(segments, ref, chars=500)

    header, text, *around = page.splitlines()
    assert header.startswith(f"[{ref}]") and "tool result: execute" in header
    assert "of 100033" in header
    assert "the server listens on port 8123" in text and len(text) == 500
    assert around[0].startswith("Earlier text: [0:3:0:")
    assert around[1] == f"More follows: [0:3:0:{int(ref.rsplit(':', 1)[1]) + 500}]"
    assert len(read(segments, "0:3:0:0", chars=10**6).splitlines()[1]) == MAX_READ_CHARS


def test_a_regex_lists_every_match_newest_first(segments):
    assert search(segments, r"port \d{4}", regex=True, scope="conversation").startswith(r"1 match for /port \d{4}/")
    result = search(segments, r"port \d{4}", regex=True, limit=1)
    assert result.startswith(r"2 matches for /port \d{4}/, newest 1 shown, newest first:")
    assert _sources(result) == ["assistant"]


def test_no_match_in_the_conversation_suggests_the_wider_scope(segments):
    assert 'Set scope="all"' in search(segments, "listens", scope="conversation")
    assert "scope" not in search(segments, "nowhere-to-be-found")


def test_ranking_still_works_without_fts5(segments, monkeypatch):
    import local_runtime.harness.capabilities.transcript.search as transcript_search

    monkeypatch.setattr(transcript_search, "bm25_rank", lambda *_args, **_kwargs: None)

    result = transcript_search.search(segments, "the dev server", scope="conversation")

    assert result.startswith('3 messages match "the dev server"; 2 hold the exact text')
    # Tool text still weighs less without FTS5.
    assert _sources(transcript_search.search(segments, "port"))[-1] == "tool result: execute"


def test_bad_input_is_explained(segments):
    for call in (
        lambda: search(segments, "   "),
        lambda: search(segments, "(", regex=True),
        lambda: read(segments, "not-a-ref"),
        lambda: read(segments, "7:1:0:0"),
        lambda: read(segments, "0:99:0:0"),
    ):
        with pytest.raises(TranscriptQueryError):
            call()


def test_the_prompt_section_names_both_tools():
    assert TRANSCRIPT_INSTRUCTIONS.startswith("## Conversation transcript\n\n")
    assert "`search_transcript`" in TRANSCRIPT_INSTRUCTIONS
    assert "`read_transcript`" in TRANSCRIPT_INSTRUCTIONS
    assert TRANSCRIPT_INSTRUCTIONS.endswith("\n")


@pytest.mark.parametrize("tool_name", ["read", "read_file"])
def test_file_read_results_are_refetched_instead_of_indexed(tmp_path, tool_name):
    segment = tmp_path / "segment-000.jsonl"
    segment.write_text("\n".join([
        _line(ModelResponse(parts=[ToolCallPart(tool_name, {"path": "config.toml"}, "c")]), "2026-10-20T00:00:00+00:00"),
        _line(ModelRequest(parts=[ToolReturnPart(tool_name, "staleSentinel", "c")]), "2026-10-20T00:00:01+00:00"),
    ]) + "\n")
    assert search([segment], "staleSentinel").startswith("No matches")
    assert f"tool call: {tool_name}" in search([segment], "config.toml")
