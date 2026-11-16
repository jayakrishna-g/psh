"""Small JSONL helpers backed by orjson."""

from __future__ import annotations

import hashlib
import mmap
import os
import tempfile
from collections.abc import Iterable
from contextlib import suppress
from pathlib import Path
from typing import Any, BinaryIO

import orjson

from local_runtime.persistence.files.atomic import atomic_replace, sync_directory
from local_runtime.persistence.files.confined_read import ReadableFile


def _dumps(obj: Any) -> bytes:
    return orjson.dumps(obj)


def read_jsonl_dicts(file: ReadableFile) -> list[dict[str, Any]]:
    """Read dict lines, skipping empty, malformed, partial, or non-dict rows."""
    try:
        fh = file.open("rb")
    except FileNotFoundError:
        return []
    # Decoded straight from bytes: the jsonlines reader decoded each line to
    # str first, which orjson then encoded again (~1.6x the CPU on long chats).
    with fh:
        return [row for raw in fh if (row := loads_jsonl_dict(raw)) is not None]


def loads_jsonl_dict(raw: bytes) -> dict[str, Any] | None:
    """One line as :func:`read_jsonl_dicts` reads it: a dict, or None to skip it."""
    # A leading record separator (RFC 7464) or byte order mark, as jsonlines skips.
    if raw.startswith(b"\x1e"):
        raw = raw[1:]
    elif raw.startswith(b"\xef\xbb\xbf"):
        raw = raw[3:]
    try:
        row = orjson.loads(raw)
    except orjson.JSONDecodeError:
        return None
    return row if isinstance(row, dict) else None


def read_jsonl_dicts_containing(file: Path, needle: bytes) -> list[dict[str, Any]]:
    """The dict lines whose raw bytes contain ``needle``, as ``read_jsonl_dicts`` reads them.

    Only matching lines are parsed, so finding one record in a long chat
    costs a byte search instead of decoding every line. ``needle`` must
    appear in the serialized line verbatim (no JSON escaping).
    """
    try:
        with file.open("rb") as fh:
            if os.fstat(fh.fileno()).st_size == 0:
                return []
            with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as data:
                rows: list[dict[str, Any]] = []
                index = data.find(needle)
                while index != -1:
                    start = data.rfind(b"\n", 0, index) + 1
                    end = data.find(b"\n", index)
                    if end == -1:
                        # The last line; a partial one fails to parse and is skipped.
                        end = len(data)
                    with suppress(orjson.JSONDecodeError):
                        row = orjson.loads(data[start:end])
                        if isinstance(row, dict):
                            rows.append(row)
                    index = data.find(needle, end + 1)
                return rows
    except FileNotFoundError:
        return []


def append_jsonl_dicts(file: Path, rows: Iterable[dict[str, Any]]) -> None:
    """Append durable records under the caller's storage lease/chat lock.

    A killed writer may leave a valid record without its newline, malformed
    JSON, or partial UTF-8. Quarantine an invalid final fragment durably before
    removing it, so subsequent appends remain readable by strict recovery.
    Serialize the batch first so an encoding failure cannot append half of it.
    """
    payload = b"".join(_dumps(row) + b"\n" for row in rows)
    if not payload:
        return
    created = not file.exists()
    with file.open("a+b") as fh:
        fh.seek(0, os.SEEK_END)
        if fh.tell():
            fh.seek(-1, os.SEEK_END)
            if fh.read(1) != b"\n":
                _repair_tail(file, fh)
        fh.write(payload)
        fh.flush()
        os.fsync(fh.fileno())
    if created:
        sync_directory(file.parent)


def _repair_tail(file: Path, fh: BinaryIO) -> None:
    """Repair only an unterminated final row; never hide interior corruption."""
    end = fh.seek(0, os.SEEK_END)
    start = end
    while start:
        chunk_start = max(0, start - 8192)
        fh.seek(chunk_start)
        chunk = fh.read(start - chunk_start)
        newline = chunk.rfind(b"\n")
        if newline >= 0:
            start = chunk_start + newline + 1
            break
        start = chunk_start
    fh.seek(start)
    tail = fh.read(end - start)
    try:
        orjson.loads(tail)
    except orjson.JSONDecodeError:
        # Keep the original bytes even if this process dies during repair.
        # Recovery scans segment-*.jsonl, so the sidecar cannot be indexed as
        # another segment. A failed quarantine write leaves the source intact.
        # Offset + content identity makes a retry after quarantine publication
        # idempotent, while distinct interrupted fragments remain preserved.
        digest = hashlib.sha256(tail).hexdigest()
        quarantine = file.with_name(f".{file.name}.{start}.{digest}.torn")
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb", prefix=f".{file.name}.{start}.", suffix=".tmp",
                dir=file.parent, delete=False,
            ) as backup:
                temporary = Path(backup.name)
                backup.write(tail)
                backup.flush()
                os.fsync(backup.fileno())
            atomic_replace(temporary, quarantine)
        finally:
            if temporary is not None:
                with suppress(OSError):
                    temporary.unlink(missing_ok=True)
        sync_directory(file.parent)
        fh.truncate(start)
        fh.seek(0, os.SEEK_END)
    else:
        fh.seek(0, os.SEEK_END)
        fh.write(b"\n")


def replace_jsonl_dicts(file: Path, rows: Iterable[dict[str, Any]]) -> None:
    """Sync complete replacement content before publishing it atomically."""
    tmp: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=f".{file.name}.",
            suffix=".tmp",
            dir=file.parent,
            delete=False,
        ) as fh:
            tmp = Path(fh.name)
            for row in rows:
                fh.write(_dumps(row) + b"\n")
            fh.flush()
            os.fsync(fh.fileno())
        atomic_replace(tmp, file)
        sync_directory(file.parent)
    finally:
        if tmp is not None:
            # A locked temp may remain, but cleanup must not mask the original
            # write/publication error or turn a completed write into failure.
            with suppress(OSError):
                tmp.unlink(missing_ok=True)
