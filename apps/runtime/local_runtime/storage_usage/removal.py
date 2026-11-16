"""Deleting what Storage was allowed to remove, as a job the desktop polls.

Deleting old runtime builds can take minutes (Windows, with an antivirus
scanning each file), so a removal runs in the background and reports each
path as it finishes; nothing gives up on a slow removal half-way.
"""

from __future__ import annotations

import os
import shutil
import stat
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from local_runtime.storage_usage.classify import REMOVING_PREFIX
from local_runtime.storage_usage.cleanup import PlannedRemoval

#: A finished job's result stays this long for the desktop to read.
FINISHED_JOB_TTL_SECONDS = 10 * 60


def remove_path(path: str) -> str | None:
    """Rename ``path`` beside itself, then delete it; the error, or None.

    The rename is one atomic step: if a file is held open (Windows) it fails
    and nothing changed, so a runtime build is never left half-deleted where
    a client would run it. A deletion that stops part-way leaves only the
    ``.removing-`` folder, which no client reads and a later removal finishes.
    """
    target = path
    name = os.path.basename(path)
    if not name.startswith(REMOVING_PREFIX):
        target = os.path.join(
            os.path.dirname(path), f"{REMOVING_PREFIX}{name}-{os.getpid()}-{int(time.time() * 1000)}"
        )
        try:
            os.rename(path, target)
        except FileNotFoundError:
            return None
        except OSError as exc:
            return str(exc)
    try:
        if os.path.isdir(target) and not os.path.islink(target):
            shutil.rmtree(target, onexc=_clear_read_only)
        else:
            os.unlink(target)
    except FileNotFoundError:
        return None
    except OSError as exc:
        return str(exc)
    return None


def _clear_read_only(function: Callable[[str], Any], path: str, error: BaseException) -> None:
    """Windows won't delete a read-only file (git objects are): clear it and retry."""
    if not isinstance(error, PermissionError):
        raise error
    os.chmod(path, stat.S_IWRITE)
    function(path)


def remove_companion(path: str) -> None:
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path, ignore_errors=True)
        else:
            os.unlink(path)
    except OSError:
        pass


@dataclass
class RemovalJob:
    planned: list[PlannedRemoval]
    #: What the re-check kept before anything was deleted.
    kept: list[dict[str, Any]]
    #: Sizes from the latest report, by path.
    sizes: dict[str, int]
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    done: int = 0
    removed: list[dict[str, Any]] = field(default_factory=list)
    finished_at: float | None = None

    @property
    def freed_bytes(self) -> int:
        return sum(item["bytes"] or 0 for item in self.removed)

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "done": self.done,
            "total": len(self.planned),
            "freedBytes": self.freed_bytes,
            "finished": self.finished_at is not None,
            "result": (
                {"removed": self.removed, "kept": self.kept, "freedBytes": self.freed_bytes}
                if self.finished_at is not None
                else None
            ),
        }

    def run(self) -> None:
        """Delete each planned path in turn (in a worker thread)."""
        try:
            for item in self.planned:
                error = remove_path(item.path)
                if error is None:
                    self.removed.append({"path": item.path, "bytes": self.sizes.get(item.path)})
                    # Records of a removed build go as soon as the build itself is gone.
                    for companion in item.companions:
                        remove_companion(companion)
                else:
                    self.kept.append({"path": item.path, "reason": "failed", "detail": error})
                self.done += 1
        finally:
            self.finished_at = time.time()


class RemovalJobs:
    """The running removal, and recent finished ones for the desktop to read."""

    def __init__(self) -> None:
        self._jobs: dict[str, RemovalJob] = {}

    def running(self) -> RemovalJob | None:
        return next((job for job in self._jobs.values() if job.finished_at is None), None)

    def add(self, job: RemovalJob) -> None:
        now = time.time()
        for job_id, finished in list(self._jobs.items()):
            if finished.finished_at is not None and now - finished.finished_at > FINISHED_JOB_TTL_SECONDS:
                del self._jobs[job_id]
        self._jobs[job.id] = job

    def get(self, job_id: str) -> RemovalJob | None:
        return self._jobs.get(job_id)
