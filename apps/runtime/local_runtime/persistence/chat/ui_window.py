"""History windows for the chat UI: the newest turns first, older ones on request.

A long chat holds tens of megabytes of model history, most of it tool results
and requests the transcript never shows. Opening one reads only its newest
turns, walking the newest segment backwards from its end. A segment's
``ui_index`` says where each line is and which model lines the UI projection
cannot use, so only the lines shown are read; without a current index the
walk scans the bytes instead and skips decoding those lines
(``UI_MODEL_LINE_MARKERS``). A cursor names the line a window starts at, so a
client can ask for the turns before it as the reader scrolls up.

Windows start at a turn start (``starts_ui_turn``), so ``load_for_ui`` of a
window's lines gives exactly the last records of the whole history. A window
that opens a chat also carries, ahead of its turns, the newest ``plan_saved``
line of each plan saved before it: the Plan panel and its accept controls read
the newest plan however long ago it was saved. A client joining windows keeps
the newest ``plan_saved`` record per slug, as ``load_for_ui``'s caller does for
the whole history, so a carried plan and its own line in an earlier page are
one plan.
"""

from __future__ import annotations

import mmap
import os
from collections.abc import Generator, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from local_runtime.persistence.chat.history_codec import bare_model_line, starts_ui_turn
from local_runtime.persistence.chat.ui_index import (
    BARE,
    PLAN,
    PLAN_LINE_HEAD,
    UiIndex,
    bare_line_head,
    current_ui_index,
    is_plan_line,
)
from local_runtime.persistence.files.jsonl import loads_jsonl_dict


class StaleHistoryCursor(ValueError):
    """The cursor does not name a turn start of the chat's history (any more)."""


@dataclass(frozen=True, slots=True)
class HistoryCursor:
    """Where a window starts: a turn's first line, by segment, offset and id."""

    seq: int
    offset: int
    line_id: str

    def encode(self) -> str:
        return f"{self.seq}:{self.offset}:{self.line_id}"

    @classmethod
    def decode(cls, value: str) -> HistoryCursor:
        try:
            seq, offset, line_id = value.split(":", 2)
            cursor = cls(int(seq), int(offset), line_id)
        except ValueError as exc:
            raise StaleHistoryCursor(f"Malformed history cursor {value!r}") from exc
        if cursor.seq < 0 or cursor.offset < 0 or not cursor.line_id:
            raise StaleHistoryCursor(f"Malformed history cursor {value!r}")
        return cursor


@dataclass(frozen=True, slots=True)
class SegmentFile:
    seq: int
    is_active: bool
    path: Path


@dataclass(frozen=True, slots=True)
class HistoryWindow:
    # Lines in history order, tagged with their segment like read_ui_history's.
    lines: list[dict[str, Any]]
    # Where the window starts when earlier history exists; None at the start.
    before: HistoryCursor | None
    # Segments this read scanned for want of a current index: worth indexing.
    unindexed: tuple[Path, ...] = ()


def read_history_window(
    segments: Sequence[SegmentFile],
    *,
    turns: int | None,
    before: HistoryCursor | None = None,
) -> HistoryWindow:
    """The UI lines of the newest ``turns`` turns before ``before`` (or the end).

    ``turns=None`` reads to the start of the history. Model lines a later
    segment's compaction carried are left out, as ``read_ui_history`` does.
    """
    owners = _carried_owners(segments)
    start_seq = before.seq if before is not None else None
    if before is not None and all(segment.seq != before.seq for segment in segments):
        raise StaleHistoryCursor(f"No segment {before.seq} in this chat")
    newest_first: list[tuple[SegmentFile, dict[str, Any]]] = []
    found = 0
    cursor: HistoryCursor | None = None
    unindexed: list[Path] = []
    for segment in reversed(segments):
        if start_seq is not None and segment.seq > start_seq:
            continue
        with _mapped(segment.path) as (view, ino):
            end = _cursor_line_start(view, before) if segment.seq == start_seq else len(view)
            index = current_ui_index(segment.path, view, ino) if view else None
            if index is None and view:
                unindexed.append(segment.path)
            for start, line in _newest_lines(view, end, index):
                if line is None:
                    continue
                if line.get("kind") == "model_message" and owners.get(str(line.get("id")), -1) > segment.seq:
                    continue
                newest_first.append((segment, line))
                if turns is not None and starts_ui_turn(line):
                    found += 1
                    if found == turns:
                        cursor = HistoryCursor(segment.seq, start, str(line.get("id")))
                        break
        if cursor is not None:
            break
    if cursor is not None and not _has_history_before(segments, cursor):
        cursor = None
    lines: list[dict[str, Any]] = []
    if before is None and cursor is not None:
        lines.extend(_plans_before(segments, cursor))
    for segment, line in reversed(newest_first):
        line["_segment_seq"] = segment.seq
        line["_segment_is_active"] = segment.is_active
        lines.append(line)
    return HistoryWindow(lines=lines, before=cursor, unindexed=tuple(unindexed))


def _plans_before(segments: Sequence[SegmentFile], cursor: HistoryCursor) -> list[dict[str, Any]]:
    """The newest ``plan_saved`` line of each plan saved before ``cursor``, in history order."""
    newest: dict[Any, tuple[SegmentFile, dict[str, Any]]] = {}
    for segment in segments:
        if segment.seq > cursor.seq:
            break
        with _mapped(segment.path) as (view, ino):
            end = cursor.offset if segment.seq == cursor.seq else len(view)
            index = current_ui_index(segment.path, view, ino) if view else None
            for start, stop in _plan_lines(view, end, index):
                line = loads_jsonl_dict(view[start:stop])
                if line is not None and line.get("kind") == "plan_saved":
                    newest.pop(line.get("slug"), None)
                    newest[line.get("slug")] = (segment, line)
    carried = []
    for segment, line in newest.values():
        line["_segment_seq"] = segment.seq
        line["_segment_is_active"] = segment.is_active
        carried.append(line)
    return carried


def _plan_lines(view: mmap.mmap | bytes, end: int, index: UiIndex | None) -> Iterator[tuple[int, int]]:
    """``(start, stop)`` of each saved-plan line before ``end``, in file order."""
    floor = 0
    if index is not None:
        for position in range(index.before(min(end, index.end))):
            if index.kinds[position] == PLAN:
                start = index.offsets[position]
                yield start, start + index.lengths[position]
        floor = min(end, index.end)
    pos = floor
    while pos < end:
        found = view.find(PLAN_LINE_HEAD, pos, end)
        if found < 0:
            return
        stop = view.find(b"\n", found, end)
        if found == 0 or view[found - 1] == 0x0A:
            if stop < 0:
                return  # an unterminated last line may be torn
            if is_plan_line(view, found):
                yield found, stop
        pos = found + 1 if stop < 0 else stop + 1


def _newest_lines(
    view: mmap.mmap | bytes, end: int, index: UiIndex | None,
) -> Iterator[tuple[int, dict[str, Any] | None]]:
    """``(start, line)`` of each line before ``end`` as the UI reads it, newest first."""
    floor = index.end if index is not None else 0
    # Only a file's unterminated last line can be a torn write; every other
    # line was appended whole. Past an index there is at most that line.
    for start, stop in _lines_backward(view, end, floor=floor):
        yield start, _display_line(view, start, stop, trusted=stop < len(view))
    if index is None:
        return
    for position in range(index.before(min(end, index.end)) - 1, -1, -1):
        start = index.offsets[position]
        if index.kinds[position] == BARE:
            message_id, stamp = index.ids[position], index.stamps[position]
            assert message_id is not None and stamp is not None  # a BARE line is indexed with both
            yield start, bare_model_line(message_id, stamp)
        else:
            yield start, loads_jsonl_dict(view[start : start + index.lengths[position]])


def _display_line(view: mmap.mmap | bytes, start: int, stop: int, *, trusted: bool) -> dict[str, Any] | None:
    """A line as ``load_for_ui`` needs it, without decoding what it never reads."""
    if trusted and (head := bare_line_head(view, start, stop)) is not None:
        return bare_model_line(*head)
    return loads_jsonl_dict(view[start:stop])


def _lines_backward(view: mmap.mmap | bytes, end: int, *, floor: int = 0) -> Iterator[tuple[int, int]]:
    """``(start, stop)`` of each line in ``[floor, end)``, newest first, without newlines.

    ``floor`` must be a line start.
    """
    pos = end
    while pos > floor:
        stop = pos - 1 if view[pos - 1] == 0x0A else pos
        newline = view.rfind(b"\n", floor, stop)
        start = newline + 1 if newline >= 0 else floor
        yield start, stop
        pos = start


def _cursor_line_start(view: mmap.mmap | bytes, cursor: HistoryCursor | None) -> int:
    """The cursor's offset, once it is checked to still start the same turn."""
    if cursor is None:
        return len(view)
    offset = cursor.offset
    if offset >= len(view) or (offset and view[offset - 1] != 0x0A):
        raise StaleHistoryCursor("History cursor is not at a line start")
    stop = view.find(b"\n", offset)
    line = loads_jsonl_dict(view[offset : len(view) if stop < 0 else stop])
    if line is None or line.get("id") != cursor.line_id or not starts_ui_turn(line):
        raise StaleHistoryCursor("History changed since the cursor was issued")
    return offset


def _carried_owners(segments: Sequence[SegmentFile]) -> dict[str, int]:
    """Model line id -> the newest segment whose compaction carried it."""
    owners: dict[str, int] = {}
    for segment in segments:
        first = _first_record(segment.path)
        if first is not None and first.get("kind") == "compaction":
            moved = first.get("carried_message_id")
            if isinstance(moved, str) and moved:
                owners[moved] = max(owners.get(moved, -1), segment.seq)
    return owners


def _first_record(path: Path) -> dict[str, Any] | None:
    try:
        fh = path.open("rb")
    except FileNotFoundError:
        return None
    with fh:
        for raw in fh:
            if (row := loads_jsonl_dict(raw)) is not None:
                return row
    return None


def _has_history_before(segments: Sequence[SegmentFile], cursor: HistoryCursor) -> bool:
    if cursor.offset > 0:
        return True
    return any(segment.seq < cursor.seq and _size(segment.path) > 0 for segment in segments)


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


@contextmanager
def _mapped(path: Path) -> Generator[tuple[mmap.mmap | bytes, int]]:
    """The file's bytes, mapped rather than copied (a long chat is tens of MB), and its inode."""
    try:
        fh = path.open("rb")
    except FileNotFoundError:
        yield b"", 0
        return
    with fh:
        stat = os.fstat(fh.fileno())
        if stat.st_size == 0:
            # mmap refuses empty files on every platform.
            yield b"", stat.st_ino
            return
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as view:
            yield view, stat.st_ino
