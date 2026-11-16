"""Phase 3 — durable turn log (outbox): append+fsync, replay, resume."""

from __future__ import annotations

from pathlib import Path

from local_runtime.chat.stream.events import Committed, Done, TextDelta
from local_runtime.chat.stream.turn_log import TurnLog


def test_append_returns_monotonic_offsets(tmp_path: Path) -> None:
    log = TurnLog(tmp_path / "turn.jsonl")
    assert log.append(TextDelta.of("a")) == 0
    assert log.append(TextDelta.of("b")) == 1
    assert log.append(Done.of()) == 2


def test_replay_reconstructs_in_order(tmp_path: Path) -> None:
    log = TurnLog(tmp_path / "turn.jsonl")
    log.append(TextDelta.of("hello"))
    log.append(Committed({"type": "committed_message", "message": {"id": "m1"}}))
    log.append(Done.of())

    events = log.replay()
    assert [e.type for e in events] == [
        "text_delta",
        "committed_message",
        "done",
    ]
    assert isinstance(events[1], Committed)


def test_fsync_on_commit_closes_durability_gap(tmp_path: Path) -> None:
    # After append returns, the bytes are on disk (a fresh reader sees them) —
    # i.e. the event is durable before any projection observes it.
    path = tmp_path / "turn.jsonl"
    log = TurnLog(path)
    log.append(TextDelta.of("durable"))
    # A separate TurnLog instance reading the same file sees the committed line.
    assert [e.type for e in TurnLog(path).replay()] == ["text_delta"]


def test_resume_from_offset_streams_remainder(tmp_path: Path) -> None:
    log = TurnLog(tmp_path / "turn.jsonl")
    for ch in "abcd":
        log.append(TextDelta.of(ch))
    # A client that already saw offsets 0-1 resumes from offset 2.
    resumed = log.replay_from(2)
    assert [e.payload["text"] for e in resumed] == ["c", "d"]


def test_replay_tolerates_torn_trailing_line(tmp_path: Path) -> None:
    path = tmp_path / "turn.jsonl"
    log = TurnLog(path)
    log.append(TextDelta.of("ok"))
    # Simulate a crash mid-write: a partial JSON line appended after a good one.
    with open(path, "a", encoding="utf-8") as fh:
        fh.write('{"type": "text_delta", "text": "tor')  # no newline, truncated
    events = TurnLog(path).replay()
    assert [e.type for e in events] == ["text_delta"]  # torn line skipped


def test_replay_empty_log(tmp_path: Path) -> None:
    assert TurnLog(tmp_path / "missing.jsonl").replay() == []


def test_projection_equivalent_to_committed_events(tmp_path: Path) -> None:
    # The persistence projection over the log yields the same committed payloads
    # a Phase-2 subscriber would have received.
    log = TurnLog(tmp_path / "turn.jsonl")
    log.append(TextDelta.of("x"))
    log.append(Committed({"type": "committed_message", "message": {"id": "m9"}}))
    log.append(Done.of())

    committed = [e for e in log.replay() if isinstance(e, Committed)]
    assert len(committed) == 1
    assert committed[0].payload["message"]["id"] == "m9"
