"""Windows-safe atomic file operations.

The canonical way to update a file without risking a torn read is to write a
sibling temp file and rename it over the target. On POSIX that rename is
atomic and never fails because of a concurrent reader. On Windows, however,
``os.replace`` (``MoveFileEx``) raises ``PermissionError`` -- WinError 5
(``ERROR_ACCESS_DENIED``) or WinError 32 (``ERROR_SHARING_VIOLATION``) -- when
an antivirus scanner (Defender scan-on-close), the Search Indexer, or a
cloud-sync agent momentarily holds a non-share-delete handle on the source or
destination. These handles clear within milliseconds, so the accepted fix
across the ecosystem (pip, PostgreSQL, rustup, npm) is a short bounded retry.
"""

from __future__ import annotations

import os
import time


def sync_directory(directory: str | os.PathLike[str]) -> None:
    """Sync directory entries on platforms that expose directory descriptors."""
    if os.name == "nt":
        # Windows does not support opening directory descriptors with os.open.
        return
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_replace(
    src: str | os.PathLike[str],
    dst: str | os.PathLike[str],
    *,
    attempts: int = 10,
) -> None:
    """``os.replace(src, dst)`` with retry/backoff for transient Windows locks.

    Retries on ``PermissionError`` -- the class Python maps WinError 5/32/33
    to -- with exponential backoff (5ms -> 200ms cap), re-raising if the last
    attempt still fails. In practice the loop only ever fires on Windows (a
    rename ``PermissionError`` is a Windows phenomenon), but a
    ``PermissionError`` on any platform is retried the same way.

    Only ``PermissionError`` is retried. Any other ``OSError`` -- e.g.
    ``FileNotFoundError`` if ``src`` was already consumed by a concurrent
    writer sharing the same temp name -- propagates immediately, on every
    platform, without retry.

    The temp ``src`` is deliberately never deleted here: the caller owns the
    temp file's lifecycle, so this stays safe even when several callers share
    a fixed temp name for one target. A failed replace leaves ``src`` in
    place; it is overwritten on the next successful write.
    """
    delay = 0.005
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.2)


def unlink_with_retry(
    path: str | os.PathLike[str],
    *,
    missing_ok: bool = False,
    attempts: int = 10,
) -> None:
    """Remove ``path`` with the same bounded Windows-lock retry policy.

    ``Path.unlink(missing_ok=True)`` is not sufficient on Windows when an AV
    scanner or indexer briefly opens a just-written migration candidate. A
    persistent lock still propagates after the final attempt so callers can
    report that cleanup remains incomplete.
    """
    delay = 0.005
    for attempt in range(attempts):
        try:
            os.unlink(path)
            return
        except FileNotFoundError:
            if missing_ok:
                return
            raise
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.2)
