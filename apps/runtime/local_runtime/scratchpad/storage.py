"""Portable filesystem shape checks for durable Scratchpad storage."""

from __future__ import annotations

import hashlib
import os
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path


def storage_path(path: Path) -> Path:
    """Use Win32 extended paths for internal storage, independent of OS policy."""
    if os.name != "nt":
        return Path(path)
    value = os.path.abspath(path)
    if value.startswith("\\\\?\\"):
        return Path(value)
    if value.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + value[2:])
    return Path("\\\\?\\" + value)


def _is_link_or_junction(path: Path) -> bool:
    if path.is_symlink():
        return True
    is_junction = getattr(path, "is_junction", None)
    return bool(is_junction is not None and is_junction())


def ensure_storage_directory(path: Path) -> None:
    """Create one storage directory without applying feature-specific ACLs."""

    path.mkdir(parents=True, exist_ok=True)
    metadata = path.lstat()
    if _is_link_or_junction(path) or not stat.S_ISDIR(metadata.st_mode):
        raise OSError(f"Scratchpad path is not a real directory: {path}")


def require_regular_storage_file(path: Path) -> None:
    """Reject links, junctions, and non-regular manifest paths."""

    metadata = path.lstat()
    if _is_link_or_junction(path) or not stat.S_ISREG(metadata.st_mode):
        raise OSError(f"Scratchpad path is not a real regular file: {path}")


@dataclass(frozen=True, slots=True)
class StorageSnapshot:
    """One bounded, immutable snapshot of a regular file."""

    path: Path
    size_bytes: int
    sha256: str


class StorageSnapshotError(OSError):
    """A portable snapshot could not be created safely."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _same_file(left: os.stat_result, right: os.stat_result) -> bool:
    """Compare file identity on every platform supported by ``pathlib``."""

    return left.st_dev == right.st_dev and left.st_ino == right.st_ino


def _require_real_path_components(base: Path, child: Path) -> Path:
    if child.is_absolute() or not child.parts or ".." in child.parts:
        raise StorageSnapshotError("invalid_path", "Snapshot path must remain below its root")

    try:
        base_metadata = base.lstat()
    except OSError as exc:
        raise StorageSnapshotError("not_found", "Snapshot root is unavailable") from exc
    if _is_link_or_junction(base) or not stat.S_ISDIR(base_metadata.st_mode):
        raise StorageSnapshotError("link", "Snapshot root must be a real directory")

    current = base
    for index, part in enumerate(child.parts):
        current = current / part
        try:
            metadata = current.lstat()
        except OSError as exc:
            raise StorageSnapshotError("not_found", "Snapshot source is unavailable") from exc
        if _is_link_or_junction(current):
            raise StorageSnapshotError("link", "Snapshot source must not contain links")
        is_last = index == len(child.parts) - 1
        if is_last and not stat.S_ISREG(metadata.st_mode):
            raise StorageSnapshotError("non_regular", "Snapshot source must be a regular file")
        if not is_last and not stat.S_ISDIR(metadata.st_mode):
            raise StorageSnapshotError("not_found", "Snapshot parent is not a directory")
    return current


def snapshot_regular_file(
    base: Path,
    child: Path,
    *,
    max_bytes: int,
    chunk_bytes: int = 1024 * 1024,
) -> StorageSnapshot:
    """Copy and hash a stable regular file below ``base`` without POSIX-only calls.

    The implementation uses ordinary binary file handles, which are portable to
    Windows. Path metadata is checked before opening, against the opened handle,
    after reading, and again at the directory entry. A same-user process can
    still modify its own files, but it cannot redirect a successful publication
    through a symlink or junction swap without the identity checks noticing.
    """

    if max_bytes < 0 or chunk_bytes <= 0:
        raise ValueError("Snapshot limits must be positive")

    source = _require_real_path_components(base, child)
    before = source.lstat()
    snapshot_path: Path | None = None
    try:
        try:
            input_file = source.open("rb")
        except OSError as exc:
            raise StorageSnapshotError("not_found", "Snapshot source could not be opened") from exc

        with input_file:
            opened_before = os.fstat(input_file.fileno())
            if not stat.S_ISREG(opened_before.st_mode) or not _same_file(before, opened_before):
                raise StorageSnapshotError("changed", "Snapshot source changed while opening")

            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix="cairnly-scratchpad-publish-",
                delete=False,
            ) as output:
                snapshot_path = Path(output.name)
                digest = hashlib.sha256()
                size_bytes = 0
                while chunk := input_file.read(chunk_bytes):
                    size_bytes += len(chunk)
                    if size_bytes > max_bytes:
                        raise StorageSnapshotError(
                            "too_large", "Snapshot source exceeded its limit"
                        )
                    digest.update(chunk)
                    output.write(chunk)
                output.flush()
                os.fsync(output.fileno())

            opened_after = os.fstat(input_file.fileno())
            if (
                not _same_file(opened_before, opened_after)
                or opened_before.st_size != opened_after.st_size
                or opened_before.st_mtime_ns != opened_after.st_mtime_ns
            ):
                raise StorageSnapshotError("changed", "Snapshot source changed while reading")

        current = _require_real_path_components(base, child)
        after = current.lstat()
        if not _same_file(opened_after, after):
            raise StorageSnapshotError("changed", "Snapshot source changed after reading")

        assert snapshot_path is not None
        return StorageSnapshot(
            path=snapshot_path,
            size_bytes=size_bytes,
            sha256=digest.hexdigest(),
        )
    except BaseException:
        if snapshot_path is not None:
            snapshot_path.unlink(missing_ok=True)
        raise
