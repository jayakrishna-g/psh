"""Tarball plumbing shared by the hand-off transfers."""

from __future__ import annotations

import json
import os
import re
import shutil
import tarfile
import threading
import time
import uuid
from collections.abc import AsyncIterable, Callable, Generator, Iterable
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import Any

import anyio
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

#: Upper bound for a spooled request body. Project trees can be large, but an
#: unbounded body could exhaust the disk of the receiving host.
MAX_ARCHIVE_BYTES = 64 * 1024 * 1024 * 1024


class HandoffError(Exception):
    """A hand-off failure with a stable code for clients."""

    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code

    @property
    def detail(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


#: Archives older than this were left behind by an interrupted transfer.
STALE_ARCHIVE_SECONDS = 24 * 60 * 60


def staging_dir(data_root: Path) -> Path:
    """Runtime-owned scratch space for archives in flight, pruned of leftovers."""

    directory = data_root / "handoff" / "archives"
    directory.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - STALE_ARCHIVE_SECONDS
    for entry in directory.iterdir():
        try:
            if entry.lstat().st_mtime < cutoff:
                remove_quietly(entry)
        except OSError:
            continue
    return directory


def new_archive_path(data_root: Path, label: str) -> Path:
    return staging_dir(data_root) / f"{label}-{uuid.uuid4().hex}.tar.gz"


def remove_quietly(path: Path) -> None:
    try:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)
        else:
            path.unlink(missing_ok=True)
    except OSError:
        pass


async def spool_body(
    chunks: AsyncIterable[bytes],
    destination: Path,
    *,
    max_bytes: int = MAX_ARCHIVE_BYTES,
) -> int:
    """Write a streamed request body to ``destination``; return its size."""

    size = 0
    try:
        async with await anyio.open_file(destination, "xb") as output:
            async for chunk in chunks:
                if not chunk:
                    continue
                size += len(chunk)
                if size > max_bytes:
                    raise HandoffError(
                        "handoff_archive_too_large",
                        f"Hand-off archives are limited to {max_bytes} bytes",
                        status_code=413,
                    )
                await output.write(chunk)
    except BaseException:
        remove_quietly(destination)
        raise
    if size == 0:
        remove_quietly(destination)
        raise HandoffError("handoff_archive_empty", "The hand-off archive is empty")
    return size


def archive_response(path: Path, *, filename: str, headers: dict[str, str] | None = None) -> FileResponse:
    """Serve a finished archive and delete it once the response is sent."""

    return FileResponse(
        path,
        media_type="application/gzip",
        filename=filename,
        headers={"Cache-Control": "no-store", **(headers or {})},
        background=BackgroundTask(remove_quietly, path),
    )


def add_json(tar: tarfile.TarFile, name: str, value: Any) -> None:
    data = json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    tar.addfile(info, BytesIO(data))


def read_json(tar: tarfile.TarFile, name: str) -> dict[str, Any]:
    try:
        member = tar.getmember(name)
    except KeyError as exc:
        raise HandoffError("handoff_archive_invalid", f"The hand-off archive has no {name}") from exc
    stream = tar.extractfile(member)
    if stream is None:
        raise HandoffError("handoff_archive_invalid", f"{name} is not a file")
    try:
        value = json.loads(stream.read().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HandoffError("handoff_archive_invalid", f"{name} is not valid JSON") from exc
    if not isinstance(value, dict):
        raise HandoffError("handoff_archive_invalid", f"{name} must be a JSON object")
    return value


def open_archive(path: Path) -> tarfile.TarFile:
    try:
        return tarfile.open(path, "r:gz")
    except (tarfile.TarError, OSError, EOFError) as exc:
        raise HandoffError("handoff_archive_invalid", "The hand-off archive is not a gzip tarball") from exc


def add_path(tar: tarfile.TarFile, path: Path, arcname: str, warnings: list[str]) -> bool:
    """Add one file, symlink or directory entry (never recursively).

    Sockets, devices and entries that vanish or change while being read are
    skipped with a warning instead of failing the whole transfer.
    """

    try:
        info = tar.gettarinfo(str(path), arcname)
    except FileNotFoundError:
        return False
    except OSError as exc:
        warnings.append(f"Skipped {arcname}: {exc.strerror or exc}")
        return False
    if info is None or not (info.isfile() or info.issym() or info.isdir() or info.islnk()):
        warnings.append(f"Skipped {arcname}: unsupported file type")
        return False
    try:
        if info.isfile():
            with path.open("rb") as stream:
                tar.addfile(info, stream)
        else:
            tar.addfile(info)
    except FileNotFoundError:
        return False
    except OSError as exc:
        # tarfile cannot rewind a partially written member, so a file that
        # shrank mid-read leaves the archive unusable. Fail loudly.
        raise HandoffError(
            "handoff_source_changed",
            f"{arcname} changed while it was being packed; retry the hand-off",
            status_code=409,
        ) from exc
    return info.isfile() or info.issym() or info.islnk()


#: ``(member name, reason)`` for each member a hand-off refused to write.
Skipped = list[tuple[str, str]]

_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def safe_member_name(name: str) -> bool:
    """A relative path that stays below the folder it is joined to."""

    if not name or "\0" in name or name.startswith("/") or _DRIVE_RE.match(name):
        return False
    if os.name == "nt" and "\\" in name:
        return False
    return ".." not in PurePosixPath(name).parts


def rebased_members(
    members: Iterable[tarfile.TarInfo],
    prefix: str,
    *,
    keep: Callable[[str], bool] = lambda _name: True,
    skipped: Skipped | None = None,
) -> list[tarfile.TarInfo]:
    """Members under ``prefix`` renamed relative to it (hard links included).

    Names that are absolute or climb out with ``..`` are dropped here, before
    any code joins them to a destination; ``skipped`` records them.
    """

    rebased: list[tarfile.TarInfo] = []
    for member in members:
        if not member.name.startswith(prefix):
            continue
        name = member.name[len(prefix) :]
        if not name or not keep(name):
            continue
        changes: dict[str, Any] = {"name": name}
        if member.islnk():
            if not member.linkname.startswith(prefix):
                continue
            changes["linkname"] = member.linkname[len(prefix) :]
        if not safe_member_name(name) or ("linkname" in changes and not safe_member_name(changes["linkname"])):
            if skipped is not None:
                skipped.append((name, "path leaves the destination"))
            continue
        rebased.append(member.replace(**changes, deep=False))
    return rebased


def contained_path(root: Path, name: str) -> Path | None:
    """``root / name`` when its parent really lies inside ``root``.

    The leaf itself is not resolved (removing a symlink is fine), but a
    symlinked directory on the way must not lead outside ``root``.
    """

    if not safe_member_name(name):
        return None
    path = root / name
    real_root = os.path.realpath(root)
    real_parent = os.path.realpath(path.parent)
    if os.path.commonpath([real_root, real_parent]) != real_root:
        return None
    return path


_exclusive_guard = threading.Lock()
_exclusive_locks: dict[str, threading.Lock] = {}


@contextmanager
def exclusive(key: str, *, code: str, message: str) -> Generator[None]:
    """Run one transfer per ``key`` in this process; a second one is refused."""

    with _exclusive_guard:
        lock = _exclusive_locks.setdefault(key, threading.Lock())
    if not lock.acquire(blocking=False):
        raise HandoffError(code, message, status_code=409)
    try:
        yield
    finally:
        lock.release()


def skipping_data_filter(skipped: Skipped) -> Callable[[tarfile.TarInfo, str], tarfile.TarInfo | None]:
    """The ``data`` extraction filter, skipping (and recording) unsafe members.

    It refuses absolute names, ``..`` traversal and links that resolve outside
    the destination — including through symlinks already on disk — and strips
    special permission bits.
    """

    def apply(member: tarfile.TarInfo, destination: str) -> tarfile.TarInfo | None:
        try:
            return tarfile.data_filter(member, destination)
        except tarfile.FilterError as exc:
            skipped.append((member.name, str(exc)))
            return None

    return apply


def files_only_filter(skipped: Skipped) -> Callable[[tarfile.TarInfo, str], tarfile.TarInfo | None]:
    """Like :func:`skipping_data_filter`, but runtime data never contains links."""

    data_filter = skipping_data_filter(skipped)

    def apply(member: tarfile.TarInfo, destination: str) -> tarfile.TarInfo | None:
        if not (member.isfile() or member.isdir()):
            skipped.append((member.name, "links are not allowed in Chat data"))
            return None
        return data_filter(member, destination)

    return apply
