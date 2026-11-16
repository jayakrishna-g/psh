"""Retention for installed runtime versions.

Every desktop release stages its own runtime under
``<runtime home>/versions/<version>/`` (a launcher plus an unpacked Python
environment: about 25,000 files and half a gigabyte) and nothing ever removed
the previous ones. One beta install had 107 of them, some 55 GB.

:func:`prune_old_runtime_versions` keeps the version this runtime is running
from and the one used most recently before it, and removes the rest. An old
version is not lost for good: if the desktop ever needs it again, it stages it
again from its own resources.

Because it deletes whole directory trees, its reach is pinned down:

* It only acts when this runtime itself runs from ``versions/<version>/``. A
  runtime started from source, or any other way, cannot tell which version is
  current, so it removes nothing.
* Only real directories directly under ``<runtime home>/versions`` whose name
  is a version (:data:`VERSION_NAME`), and the same names under
  ``runtime-bin-cache`` (downloaded runtime binaries for SSH targets). Never
  ``toolchain/versions`` (git, node, uv, …), never a symlink, never a file.
* Never a version a live runtime process still points at
  (``instances/*/runtime.lock``), nor one a running process's executable lies
  in: on macOS and Linux a version in use can be renamed, so a missing lock
  must not be all that protects it.
* A version is renamed aside before anything in it is deleted. A version in
  use cannot be renamed on Windows, so it is skipped whole rather than left
  half-deleted; a leftover from an interrupted delete, in ``versions`` or in
  ``runtime-bin-cache``, is finished next time, and its registry record
  dropped. The delete never follows a symlink or junction out of the tree.

It runs weekly (:data:`PRUNE_PERIOD`). One run spends at most
:data:`PRUNE_BUDGET` deleting, checked between files, not only between
versions, so a slow tree stops at the budget and is finished next run. The
binary cache goes first, then installs least recently used first. A long
backlog (a version takes about 20 seconds to delete) is cleared over several
weekly runs instead of holding the job queue. Every run logs
``runtime_version_prune_complete``, with what it removed from both places and
how many deletes are still pending.
"""

from __future__ import annotations

import json
import os
import re
import stat
import sys
import time
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path

import psutil
import structlog
from local_runtime.scheduler import scheduler
from local_runtime.settings import runtime_install_root

logger = structlog.get_logger(__name__)

#: How many versions are kept besides the one in use: the one used most
#: recently before it, to fall back on.
PREVIOUS_VERSIONS_KEPT = 1

#: How long one run may spend deleting. The rest waits for the next run.
PRUNE_BUDGET = timedelta(minutes=10)

#: How often the job runs: weekly is enough to keep up with releases, which
#: each add one version. A backlog is cleared a budget at a time, about 28
#: versions per run.
PRUNE_PERIOD = timedelta(days=7)

#: A version directory's name, as the desktop writes it: ``26.1008.0`` or
#: ``26.1008.0-beta.24``, and nothing looser. A name it does not recognise
#: (``26.1008.0-beta.24.bak``, a future format) is never deleted, and if the
#: running version's own name does not match, the job removes nothing.
VERSION_NAME = re.compile(r"^\d+\.\d+\.\d+(?:-[A-Za-z]+\.\d+)?$")

#: What a version is renamed to while it is deleted: ``.<version>.pruning-<n>``.
#: The leading dot keeps it from matching :data:`VERSION_NAME`.
_PRUNING_MARK = ".pruning-"


def _executable() -> Path:
    """The interpreter this runtime runs on (a seam for tests)."""
    return Path(sys.executable)


@scheduler.every(
    id="runtime.version_pruning",
    period=PRUNE_PERIOD,
    timeout=PRUNE_BUDGET + timedelta(minutes=10),
)
def prune_old_runtime_versions() -> None:
    """Remove installed runtime versions other than the current one and the
    one used most recently before it."""
    root = runtime_install_root()
    versions = root / "versions"
    if not _is_real_dir(versions):
        return
    current = _current_version(versions)
    if current is None:
        # Not running from versions/<version>/ (from source, a test): there is
        # no telling which version is in use, so nothing is safe to remove.
        logger.debug("runtime_version_prune_skipped", reason="not_running_from_versions")
        return

    deadline = time.monotonic() + PRUNE_BUDGET.total_seconds()
    registry = root / "registry" / "versions"
    cache = root / "runtime-bin-cache"
    has_cache = _is_real_dir(cache)

    # What earlier runs renamed aside and did not finish, in both places, and
    # the registry records of versions whose delete that completes.
    _finish_interrupted_deletes(versions, deadline, registry=registry)
    if has_cache:
        _finish_interrupted_deletes(cache, deadline)

    installed = _version_dirs(versions)
    in_use = _versions_of_live_runtimes(root, versions) | _versions_of_running_processes(versions)
    previous = sorted(
        (name for name in installed if name != current),
        key=lambda name: _last_used(root, versions, name),
        reverse=True,
    )[:PREVIOUS_VERSIONS_KEPT]
    keep = {current, *previous, *in_use}

    # The binary cache first: a few downloaded binaries, quick to delete, which
    # would otherwise wait out a whole backlog of installs.
    cache_removed: list[str] = []
    if has_cache:
        for name in _version_dirs(cache):
            if time.monotonic() >= deadline:
                break
            if name not in keep and _remove(cache / name, deadline) is not None:
                cache_removed.append(name)

    removed: list[str] = []
    skipped: list[str] = []
    # Least recently used first, so a budgeted run removes the least useful.
    waiting = sorted(
        (name for name in installed if name not in keep),
        key=lambda name: _last_used(root, versions, name),
    )
    while waiting and time.monotonic() < deadline:
        name = waiting.pop(0)
        if _remove(versions / name, deadline) is None:
            skipped.append(name)
            continue
        # Gone from versions/, so no longer installed, even if part of its
        # tree waits renamed aside for the next run (``pending_deletes``).
        _unlink(registry / f"{name}.json")
        removed.append(name)

    # Every run says what it did, a run with nothing to do included: an
    # operator checking on a beta can tell "ran, nothing left" from "never ran".
    logger.info(
        "runtime_version_prune_complete",
        current=current,
        kept=sorted(keep),
        removed=removed,
        cache_removed=cache_removed,
        skipped_in_use=skipped,
        left_for_next_run=len(waiting),
        pending_deletes=_pending_count(versions) + (_pending_count(cache) if has_cache else 0),
    )


def _current_version(versions: Path) -> str | None:
    """The version directory this process runs from, or ``None``."""
    try:
        relative = _executable().resolve().relative_to(versions.resolve())
    except (OSError, ValueError):
        return None
    name = relative.parts[0] if relative.parts else ""
    return name if VERSION_NAME.match(name) else None


def _version_dirs(parent: Path) -> list[str]:
    """Names of real (non-symlink) directories under ``parent`` that are
    named like a version."""
    names: list[str] = []
    for child in _children(parent):
        if VERSION_NAME.match(child.name) and _is_real_dir(child):
            names.append(child.name)
    return names


def _last_used(root: Path, versions: Path, name: str) -> float:
    """When ``name`` was last used: the desktop rewrites the version's
    registry record every time it launches that version."""
    stamps = [_mtime(versions / name), _mtime(root / "registry" / "versions" / f"{name}.json")]
    return max(stamps)


def _versions_of_live_runtimes(root: Path, versions: Path) -> set[str]:
    """Versions that a running runtime process still points at, from the
    instance locks: its recorded version, and the version its launcher is in."""
    live: set[str] = set()
    for instance in _children(root / "instances"):
        try:
            lock = json.loads((instance / "runtime.lock").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(lock, dict):
            continue
        pid = lock.get("pid")
        if not isinstance(pid, int) or not psutil.pid_exists(pid):
            continue
        version = lock.get("version")
        if isinstance(version, str) and VERSION_NAME.match(version):
            live.add(version)
        launcher = lock.get("pyapp_launcher")
        if isinstance(launcher, str):
            try:
                relative = Path(launcher).resolve().relative_to(versions.resolve())
            except (OSError, ValueError):
                continue
            if relative.parts and VERSION_NAME.match(relative.parts[0]):
                live.add(relative.parts[0])
    return live


def _versions_of_running_processes(versions: Path) -> set[str]:
    """Versions whose files a running process was started from: its executable
    lies under ``versions/<version>/``.

    A second signal beside the instance locks. On Windows a version in use
    cannot be renamed, so ``_remove`` skips it anyway; on macOS and Linux the
    rename succeeds under a live interpreter, and a missing or unreadable lock
    would leave the locks as the only thing between this job and the files a
    running runtime still loads.
    """
    try:
        root = versions.resolve()
    except OSError:
        return set()
    found: set[str] = set()
    for process in psutil.process_iter(["exe"]):
        exe = (getattr(process, "info", None) or {}).get("exe")
        if not exe:
            continue  # gone, or another user's process the job may not inspect
        try:
            relative = Path(exe).resolve().relative_to(root)
        except (OSError, ValueError):
            continue
        if relative.parts and VERSION_NAME.match(relative.parts[0]):
            found.add(relative.parts[0])
    return found


def _remove(directory: Path, deadline: float | None = None) -> bool | None:
    """Delete ``directory``, renaming it aside first.

    ``None`` when it could not be renamed, which on Windows means something
    still has it open: it is left exactly as it was. ``True`` once it is gone,
    ``False`` when it was renamed aside but not all of it could be deleted by
    ``deadline``; :func:`_finish_interrupted_deletes` finishes it next run.
    """
    aside = directory.with_name(f".{directory.name}{_PRUNING_MARK}{os.getpid()}-{time.time_ns()}")
    try:
        os.rename(directory, aside)
    except OSError as exc:
        logger.debug("runtime_version_in_use", path=str(directory), error=str(exc))
        return None
    return _delete_tree(aside, deadline)


def _finish_interrupted_deletes(
    parent: Path, deadline: float, *, registry: Path | None = None
) -> None:
    """Delete what an earlier run renamed aside but did not finish deleting,
    and, once a version's tree is gone, its registry record."""
    for child in _children(parent):
        if time.monotonic() >= deadline:
            return
        name = _aside_version(child.name)
        if name is None or not _is_real_dir(child):
            continue
        if _delete_tree(child, deadline) and registry is not None and not (parent / name).exists():
            # The run that renamed it aside died before unlinking the record.
            _unlink(registry / f"{name}.json")


def _aside_version(aside_name: str) -> str | None:
    """The version a renamed-aside tree (``.<version>.pruning-<n>``) was."""
    if not aside_name.startswith(".") or _PRUNING_MARK not in aside_name:
        return None
    name = aside_name[1 : aside_name.index(_PRUNING_MARK)]
    return name if VERSION_NAME.match(name) else None


def _pending_count(parent: Path) -> int:
    """Renamed-aside trees still waiting to be deleted."""
    return sum(1 for child in _children(parent) if _aside_version(child.name) is not None)


class _OutOfTime(Exception):
    """The run's budget ran out in the middle of a delete."""


def _delete_tree(directory: Path, deadline: float | None = None) -> bool:
    """Delete ``directory`` and everything in it, without following a symlink
    or a junction out of it. ``False`` when something is left: the budget ran
    out (checked between entries, so one slow tree cannot overrun the job's
    time limit), or a file was still held. The rest waits for the next run."""
    try:
        _clear(directory, deadline)
        os.rmdir(directory)
        return True
    except _OutOfTime:
        return False
    except OSError as exc:
        logger.debug("runtime_version_delete_incomplete", path=str(directory), error=str(exc))
        return False


def _clear(directory: Path | str, deadline: float | None) -> None:
    with os.scandir(directory) as scan:
        entries = list(scan)
    for entry in entries:
        if deadline is not None and time.monotonic() >= deadline:
            raise _OutOfTime
        if entry.is_junction():
            os.rmdir(entry.path)  # the link only; its target is not ours
        elif entry.is_symlink():
            _unlink_link(entry.path)
        elif entry.is_dir(follow_symlinks=False):
            _clear(entry.path, deadline)
            _with_write_bit(os.rmdir, entry.path)
        else:
            _with_write_bit(os.unlink, entry.path)


def _unlink_link(path: str) -> None:
    """Remove a symlink itself; on Windows a directory symlink needs rmdir."""
    try:
        os.unlink(path)
    except (IsADirectoryError, PermissionError):
        os.rmdir(path)


def _with_write_bit(remove: Callable[[str], object], path: str) -> None:
    """Windows refuses to delete a read-only entry: clear the bit and retry."""
    try:
        remove(path)
    except PermissionError:
        os.chmod(path, stat.S_IWRITE)
        remove(path)


def _is_real_dir(path: Path) -> bool:
    """A directory that is itself there: not a symlink, not a Windows
    junction, either of which would point the delete somewhere else."""
    try:
        if os.path.isjunction(path):
            return False
        return stat.S_ISDIR(path.lstat().st_mode)  # lstat: a symlink is not a directory here
    except OSError:
        return False


def _children(directory: Path) -> list[Path]:
    try:
        return list(directory.iterdir())
    except OSError:
        return []


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass
