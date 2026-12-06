"""What Storage may remove, decided again when someone asks, from fresh facts,
never from what the page showed minutes earlier.

Only these qualify, each only while nothing uses it:

- an older runtime build (``runtime/versions/<v>``): not this runtime's
  version, not run by a live runtime, not being installed right now;
- a runtime's log folder (``logs/runtime/<id>``): its runtime is not live and
  is not this one;
- a rotated log file (``main.1.log``, ``runtime.log.1``, …);
- the old layout's runtime folder (``~/.cairnly-runtime``), or what is left of it
  after an interrupted removal.

Anything written in the last few minutes is kept: something may be using it
that the instance list doesn't know about.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from local_runtime.storage_usage.classify import (
    REMOVING_PREFIX,
    ROTATED_LOG,
    KnownInstance,
    is_legacy_home_leftover,
    is_within,
    same_path,
)

#: Anything written more recently than this is kept.
RECENTLY_WRITTEN_SECONDS = 15 * 60


@dataclass(frozen=True)
class StoragePaths:
    cairnly_home: str
    runtime_home: str
    log_root: str
    data_dir: str
    #: A runtime folder from before the unified data folder layout.
    legacy_runtime_home: str | None = None
    #: Where Cairnly makes git worktrees, shared by every Cairnly app.
    worktrees_root: str | None = None


@dataclass(frozen=True)
class RemovalContext:
    paths: StoragePaths
    current_version: str | None
    own_logs_dir: str | None
    instances: Sequence[KnownInstance]
    now: float


@dataclass
class PlannedRemoval:
    path: str
    reason: str
    #: Small records that only describe ``path`` (a build's registry entry,
    #: stopped instances' state). Removed once ``path`` is gone, so no client
    #: finds a record pointing at a deleted build.
    companions: list[str] = field(default_factory=list)


def removable_reason(path: str, paths: StoragePaths) -> str | None:
    # Only paths as the scan reported them: absolute and normalised.
    if not path or not os.path.isabs(path) or os.path.normpath(path) != path:
        return None
    parent, name = os.path.dirname(path), os.path.basename(path)
    if same_path(parent, os.path.join(paths.runtime_home, "versions")):
        return "old-runtime"
    if same_path(parent, os.path.join(paths.log_root, "runtime")):
        return "inactive-logs"
    legacy = paths.legacy_runtime_home
    if legacy and not is_within(paths.cairnly_home, path) and (
        same_path(path, legacy) or is_legacy_home_leftover(path, legacy)
    ):
        return "legacy-home"
    if is_within(paths.log_root, path) and not same_path(paths.log_root, path) and ROTATED_LOG.search(name):
        return "rotated-log"
    return None


def plan_removal(
    requested: Sequence[str], context: RemovalContext
) -> tuple[list[PlannedRemoval], list[dict[str, Any]]]:
    planned: list[PlannedRemoval] = []
    kept: list[dict[str, Any]] = []
    for path in dict.fromkeys(requested):
        reason = removable_reason(path, context.paths)
        if reason is None:
            kept.append({"path": path, "reason": "not-removable"})
            continue
        verdict = _check(path, reason, context)
        if verdict:
            kept.append({"path": path, "reason": verdict})
        else:
            planned.append(PlannedRemoval(path, reason, _companions(path, reason, context)))

    # A path inside a folder that is being removed goes with that folder.
    def inside(path: str) -> bool:
        return any(item.path != path and is_within(item.path, path) for item in planned)

    return [item for item in planned if not inside(item.path)], [item for item in kept if not inside(item["path"])]


def _check(path: str, reason: str, context: RemovalContext) -> str | None:
    if not os.path.lexists(path):
        return "not-removable"
    if reason == "rotated-log":
        return None if os.path.isfile(path) and not os.path.islink(path) else "not-removable"
    if not os.path.isdir(path) or os.path.islink(path):
        return "not-removable"
    # A folder an earlier removal took out of use: no client reads it.
    if os.path.basename(path).startswith(REMOVING_PREFIX):
        return None
    recent = context.now - RECENTLY_WRITTEN_SECONDS

    if reason == "old-runtime":
        version = os.path.basename(path)
        if version == context.current_version:
            return "in-use"
        if any(item.live and item.version == version for item in context.instances):
            return "in-use"
        # A client starting an older version stages and unpacks it here first.
        return "recently-written" if newest_write(path, 3) > recent else None

    if reason == "inactive-logs":
        if context.own_logs_dir and same_path(context.own_logs_dir, path):
            return "in-use"
        owner = next((item for item in context.instances if same_path(item.logs_dir, path)), None)
        if owner and owner.live:
            return "in-use"
        return "recently-written" if newest_write(path, 1) > recent else None

    # legacy-home
    if any(item.live and is_within(path, item.dir) for item in context.instances):
        return "in-use"
    return "recently-written" if newest_write(path, 2) > recent else None


def _companions(path: str, reason: str, context: RemovalContext) -> list[str]:
    if reason != "old-runtime" or os.path.basename(path).startswith(REMOVING_PREFIX):
        return []
    runtime_home = context.paths.runtime_home
    version = os.path.basename(path)
    instances_root = os.path.join(runtime_home, "instances")
    companions = [os.path.join(runtime_home, "registry", "versions", f"{version}.json")]
    for item in context.instances:
        if item.live or item.version != version:
            continue
        companions += [
            os.path.join(runtime_home, "registry", "instances", f"{item.id}.json"),
            os.path.join(runtime_home, "registry", f"{item.id}.json"),
        ]
        if is_within(instances_root, item.dir) and not same_path(instances_root, item.dir):
            companions.append(item.dir)
    return companions


def newest_write(path: str, depth: int) -> float:
    """Newest modification time at ``path`` and up to ``depth`` levels below it."""
    newest = 0.0

    def visit(current: str, remaining: int) -> None:
        nonlocal newest
        try:
            info = os.lstat(current)
        except OSError:
            return
        newest = max(newest, info.st_mtime)
        if remaining <= 0 or not os.path.isdir(current) or os.path.islink(current):
            return
        try:
            names = os.listdir(current)
        except OSError:
            return
        for name in names:
            visit(os.path.join(current, name), remaining - 1)

    visit(path, depth)
    return newest
