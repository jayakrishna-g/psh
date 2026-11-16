"""Where each line of a segment is, and whether the chat UI reads it.

Opening a chat reads its newest turns (``ui_window``). Without help, that
walks back over every byte of those turns to tell the lines the transcript
shows from the tool rounds it never reads, which in a long agent chat are
nine tenths of the bytes. This index records each whole line's offset and
length once, and for a model line the UI never decodes its id and timestamp
(all ``load_for_ui`` reads of it), so a window reads only the lines it needs.

It is a cache beside the segment (``.segment-NNN.ui-index``), never the
source of truth: checked against the segment on every use, extended as the
segment grows, and dropped when the segment was rewritten or replaced.
"""

from __future__ import annotations

import mmap
import os
import re
import tempfile
import zlib
from bisect import bisect_left
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import orjson

from local_runtime.persistence.chat.history_codec import UI_MODEL_LINE_MARKERS
from local_runtime.persistence.files.atomic import atomic_replace

INDEX_VERSION = 2
# A line the UI reads (decoded at read time; one that does not parse is skipped
# there, as the scanning reader skips it), a model line it only needs the id
# and timestamp of, and a saved plan (read like DECODE; listed so a window can
# carry the newest plans from before it without scanning for them).
DECODE, BARE, PLAN = 0, 1, 2
_SUFFIX = ".ui-index"
# The compact head the store writes model lines with (key order included). A
# line written any other way never matches, so it is always decoded.
_MODEL_LINE_HEAD = re.compile(rb'\{"kind":"model_message","id":"([^"\\]*)","ts":"([^"\\]*)",')
# The compact head of a saved plan's line (``MessageStore.append_plan_saved``).
PLAN_LINE_HEAD = b'{"kind":"plan_saved",'


def ui_index_path(segment: Path) -> Path:
    return segment.with_name(f".{segment.stem}{_SUFFIX}")


def is_ui_index(path: Path) -> bool:
    return path.name.startswith(".") and path.name.endswith(_SUFFIX)


@dataclass(slots=True)
class UiIndex:
    """Whole lines of a segment up to ``end``, in file order."""

    end: int
    offsets: list[int]
    lengths: list[int]
    kinds: list[int]
    ids: list[str | None]
    stamps: list[str | None]

    def before(self, offset: int) -> int:
        """How many indexed lines start before ``offset``."""
        return bisect_left(self.offsets, offset)


def bare_line_head(view: mmap.mmap | bytes, start: int, stop: int) -> tuple[str, str] | None:
    """A whole model line's id and timestamp, when ``load_for_ui`` reads nothing else of it."""
    head = _MODEL_LINE_HEAD.match(view, start, stop)
    if head is None or any(view.find(marker, start, stop) >= 0 for marker in UI_MODEL_LINE_MARKERS):
        return None
    return head[1].decode(), head[2].decode()


def is_plan_line(view: mmap.mmap | bytes, start: int) -> bool:
    """Whether the line at ``start`` is a saved plan, as the store writes one."""
    return view[start : start + len(PLAN_LINE_HEAD)] == PLAN_LINE_HEAD


def current_ui_index(segment: Path, view: mmap.mmap | bytes, ino: int) -> UiIndex | None:
    """The segment's index, extended over lines appended since; None if absent or stale.

    ``view`` is the segment's bytes and ``ino`` its inode, read by the caller
    under the chat's lock. Lines appended since the index was saved are added
    and saved again.
    """
    index = _load(segment, view, ino)
    if index is None:
        return None
    if _extend(index, view):
        _save(segment, index, view, ino)
    return index


@dataclass(slots=True)
class UiIndexBuild:
    """An index being built a step at a time, and what it was built from."""

    index: UiIndex
    ino: int
    check: int


def build_ui_index(segment: Path) -> bool:
    """Index the whole segment in one step (call under the chat's lock). False if it is gone or empty."""
    build, _ = build_ui_index_step(segment, None, budget=None)
    return build is not None


def build_ui_index_step(
    segment: Path, build: UiIndexBuild | None, *, budget: int | None,
) -> tuple[UiIndexBuild | None, bool]:
    """Index up to ``budget`` more bytes of whole lines (call under the chat's lock).

    Each step opens and closes the segment, so the lock can be let go between
    steps: a long segment is indexed without holding up the chat's writers for
    the whole scan, and no handle stays open across a rewrite (Windows refuses
    to replace a file that is open). Returns the build so far and whether it is
    finished; a finished index is saved. ``(None, True)`` when the segment is
    gone or empty, or was rewritten since the build began.
    """
    try:
        fh = segment.open("rb")
    except FileNotFoundError:
        return None, True
    with fh:
        stat = os.fstat(fh.fileno())
        if stat.st_size == 0:
            return None, True
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as view:
            if build is None:
                build = UiIndexBuild(
                    index=UiIndex(end=0, offsets=[], lengths=[], kinds=[], ids=[], stamps=[]),
                    ino=stat.st_ino,
                    check=0,
                )
            elif not _unchanged(view, build, stat.st_ino):
                return None, True
            limit = None if budget is None else build.index.end + budget
            _extend(build.index, view, limit=limit)
            build.check = _check(view, build.index)
            finished = view.find(b"\n", build.index.end) < 0
            if finished:
                _save(segment, build.index, view, build.ino)
    return build, finished


def _unchanged(view: mmap.mmap | bytes, build: UiIndexBuild, ino: int) -> bool:
    """Whether the lines a build has indexed are still the segment's (appends allowed)."""
    end = build.index.end
    return (
        ino == build.ino
        and end <= len(view)
        and (end == 0 or view[end - 1] == 0x0A)
        and _check(view, build.index) == build.check
    )


def _extend(index: UiIndex, view: mmap.mmap | bytes, *, limit: int | None = None) -> bool:
    """Add the whole lines after ``index.end`` (those starting before ``limit``); True if any were added."""
    added = False
    pos = index.end
    size = len(view)
    while pos < size and (limit is None or pos < limit):
        stop = view.find(b"\n", pos)
        if stop < 0:
            # An unterminated last line may be a torn write: never indexed.
            break
        if stop > pos:
            bare = bare_line_head(view, pos, stop)
            index.offsets.append(pos)
            index.lengths.append(stop - pos)
            index.kinds.append(BARE if bare else PLAN if is_plan_line(view, pos) else DECODE)
            index.ids.append(bare[0] if bare else None)
            index.stamps.append(bare[1] if bare else None)
            added = True
        pos = stop + 1
    index.end = pos
    return added


def _check(view: mmap.mmap | bytes, index: UiIndex) -> int:
    """A checksum of the last indexed line, which a rewrite of the segment changes."""
    if not index.offsets:
        return 0
    start = index.offsets[-1]
    return zlib.crc32(view[start : start + index.lengths[-1]])


def _load(segment: Path, view: mmap.mmap | bytes, ino: int) -> UiIndex | None:
    try:
        data = orjson.loads(ui_index_path(segment).read_bytes())
    except (FileNotFoundError, orjson.JSONDecodeError, OSError):
        return None
    try:
        index = UiIndex(
            end=int(data["end"]),
            offsets=list(data["o"]),
            lengths=list(data["n"]),
            kinds=list(data["k"]),
            ids=list(data["i"]),
            stamps=list(data["t"]),
        )
        fresh = (
            data["v"] == INDEX_VERSION
            and data["ino"] == ino
            and index.end <= len(view)
            and (index.end == 0 or view[index.end - 1] == 0x0A)
            and len({len(index.offsets), len(index.lengths), len(index.kinds), len(index.ids), len(index.stamps)}) == 1
            and data["check"] == _check(view, index)
        )
    except (KeyError, TypeError, ValueError, IndexError):
        return None
    return index if fresh else None


def _save(segment: Path, index: UiIndex, view: mmap.mmap | bytes, ino: int) -> None:
    """Best effort: a cache that fails to save is rebuilt next time."""
    payload: dict[str, Any] = {
        "v": INDEX_VERSION,
        "ino": ino,
        "end": index.end,
        "check": _check(view, index),
        "o": index.offsets,
        "n": index.lengths,
        "k": index.kinds,
        "i": index.ids,
        "t": index.stamps,
    }
    target = ui_index_path(segment)
    tmp: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", prefix=f"{target.name}.", suffix=".tmp", dir=target.parent, delete=False,
        ) as fh:
            tmp = Path(fh.name)
            fh.write(orjson.dumps(payload))
        atomic_replace(tmp, target)
        tmp = None
    except OSError:
        pass
    finally:
        if tmp is not None:
            with suppress(OSError):
                tmp.unlink()
