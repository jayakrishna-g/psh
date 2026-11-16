"""A search ref remains readable after records excluded by search's limits."""

from __future__ import annotations

import json
import re

import pytest
from local_runtime.harness.capabilities.transcript import search as transcript
from local_runtime.harness.capabilities.transcript.work import SearchWork


def record(text, *, tool=False):
    part = {"part_kind": "tool-return" if tool else "user-prompt", "content": text}
    if tool:
        part["tool_name"] = "execute"
    return json.dumps({"kind": "model_message", "payload": {"kind": "request", "parts": [part]}}) + "\n"


@pytest.mark.parametrize("regex", [False, True])
def test_search_ref_after_oversized_record_reads_and_pages_within_one_segment(tmp_path, regex):
    path = tmp_path / "segment-000.jsonl"
    target = "MATCH_LATER_42 " + "readable evidence " * 40
    path.write_text(record("x" * (8 * 1024 * 1024), tool=True) + record(target))

    found = transcript.search([path], "MATCH_LATER_42", regex=regex)
    assert "were not searched" in found
    ref = re.search(r"\[(\d+:\d+:\d+:\d+)\]", found).group(1)
    assert ref == "0:2:0:0"
    page = transcript.read([path], ref, chars=200)
    assert page.splitlines()[1] == target[:200]
    assert "More follows: [0:2:0:200]" in page
    next_page = transcript.read([path], "0:2:0:200", chars=200)
    assert next_page.splitlines()[1] == target[200:400]
    assert "Earlier text: [0:2:0:0]" in next_page


def test_requested_record_still_obeys_the_record_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(transcript, "MAX_LINE_BYTES", 256)
    path = tmp_path / "segment-000.jsonl"
    path.write_text(record("x" * 1024, tool=True) + record("small later message"))
    with pytest.raises(transcript.TranscriptQueryError, match="read limit"):
        transcript.read([path], "0:1:0:0")


def test_a_ref_past_the_source_budget_is_still_readable(tmp_path, monkeypatch):
    """Search of a segment over the budget returns refs from its end, so a
    read seeks past what precedes them rather than spending the budget."""
    monkeypatch.setattr(transcript, "MAX_LINE_BYTES", 256)
    monkeypatch.setattr(transcript, "MAX_SOURCE_BYTES", 700)
    monkeypatch.setattr(transcript, "_SKIP_CHUNK_BYTES", 100)
    path = tmp_path / "segment-000.jsonl"
    path.write_text(record("x" * 1024, tool=True) + record("y" * 1024, tool=True) + record("later message"))
    assert transcript.read([path], "0:3:0:0").splitlines()[1] == "later message"
    with pytest.raises(transcript.TranscriptQueryError, match="Nothing"):
        transcript.read([path], "0:4:0:0")


def test_line_zero_is_not_a_record(tmp_path):
    path = tmp_path / "segment-000.jsonl"
    path.write_text(record("first message"))
    with pytest.raises(transcript.TranscriptQueryError, match="Nothing"):
        transcript.read([path], "0:0:0:0")


def test_missing_part_does_not_scan_past_the_requested_record(tmp_path, monkeypatch):
    monkeypatch.setattr(transcript, "MAX_LINE_BYTES", 256)
    path = tmp_path / "segment-000.jsonl"
    path.write_text(record("requested message") + record("x" * 1024, tool=True))
    with pytest.raises(transcript.TranscriptQueryError, match="Nothing.*0:1:1:0"):
        transcript.read([path], "0:1:1:0")


@pytest.mark.parametrize("stop", ["cancel", "deadline"])
def test_skipping_predecessors_keeps_cooperative_work_checks(tmp_path, monkeypatch, stop):
    monkeypatch.setattr(transcript, "MAX_LINE_BYTES", 256)
    monkeypatch.setattr(transcript, "_SKIP_CHUNK_BYTES", 64)
    path = tmp_path / "segment-000.jsonl"
    path.write_text(record("x" * 1024, tool=True) + record("later message"))
    work = SearchWork()
    check = work.check
    checks = 0

    def stop_during_skip():
        nonlocal checks
        checks += 1
        if checks == 3:  # Seeking has read a chunk; stop before it reaches the record.
            if stop == "cancel":
                work.cancelled.set()
            else:
                work.deadline = 0
        check()

    monkeypatch.setattr(work, "check", stop_during_skip)
    with pytest.raises(transcript.TranscriptQueryError, match="cancelled" if stop == "cancel" else "time limit"):
        transcript.read([path], "0:2:0:0", _work=work)
