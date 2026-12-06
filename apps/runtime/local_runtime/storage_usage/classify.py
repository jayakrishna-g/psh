"""What the entries of the Cairnly data folder are: which category each counts
toward, and which runtime builds and log folders are still used. Pure
functions over a scanned tree (``scan.py``)."""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

StorageNode = dict[str, Any]

TOP_LEVEL_CATEGORIES = {
    "logs": "logs",
    "workspaces": "projects",
    "virtual-workspaces": "projects",
    "ghost-workspace": "projects",
    "handoff": "projects",
    "handoff-projects": "projects",
    "memory": "projects",
    "cache": "caches",
    "secrets": "settings",
    "auth-store": "settings",
}

RUNTIME_CATEGORIES = {
    "versions": "runtime",
    "instances": "runtime",
    "registry": "runtime",
    "toolchain": "toolchain",
    "cache": "caches",
    "remote-toolchain-cache": "caches",
}

CATEGORY_ORDER = ("runtime", "toolchain", "projects", "databases", "logs", "caches", "settings", "other")

DATABASE_FILE = re.compile(r"\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$|\.bak$", re.IGNORECASE)
SETTINGS_FILE = re.compile(r"\.(?:json|lock|toml|ya?ml)$|^\.runtime", re.IGNORECASE)
#: Prefix of a folder a removal took out of use and is deleting.
REMOVING_PREFIX = ".removing-"
#: Rotated copies: ``runtime.log.1``, ``setup.ndjson.1``, ``main.2.log``, ``main.old.log``.
ROTATED_LOG = re.compile(r"\.(?:log|ndjson)\.\d+$|\.(?:\d+|old)\.log$")


def _normal(path: str) -> str:
    return os.path.normcase(os.path.normpath(path))


def same_path(left: str, right: str) -> bool:
    return _normal(left) == _normal(right)


def is_within(parent: str, path: str) -> bool:
    """Whether ``path`` is ``parent`` or inside it, by the platform's rules."""
    parent_n, path_n = _normal(parent), _normal(path)
    if parent_n == path_n:
        return True
    try:
        return os.path.commonpath([parent_n, path_n]) == parent_n
    except ValueError:  # different drives on Windows
        return False


def is_legacy_home_leftover(path: str, legacy_runtime_home: str | None) -> bool:
    """The old runtime folder after a removal renamed it and stopped part-way
    (``~/.removing-.cairnly-runtime-<pid>-<time>``): it sits beside where it was,
    outside every Cairnly folder, so it is looked for by name."""
    if not legacy_runtime_home:
        return False
    return same_path(os.path.dirname(path), os.path.dirname(legacy_runtime_home)) and os.path.basename(
        path
    ).startswith(f"{REMOVING_PREFIX}{os.path.basename(legacy_runtime_home)}-")


def find_node(tree: StorageNode, path: str) -> StorageNode | None:
    """The kept node at ``path``, if the scan kept it."""
    if same_path(tree["path"], path):
        return tree
    for child in tree.get("children") or []:
        if is_within(child["path"], path):
            return find_node(child, path)
    return None


def _visit(node: StorageNode, fn: Callable[[StorageNode], None]) -> None:
    fn(node)
    for child in node.get("children") or []:
        _visit(child, fn)


def _top_level_category(node: StorageNode) -> str:
    named = TOP_LEVEL_CATEGORIES.get(node["name"])
    if named:
        return named
    if node["kind"] != "directory":
        if DATABASE_FILE.search(node["name"]):
            return "databases"
        if SETTINGS_FILE.search(node["name"]):
            return "settings"
    return "other"


def categorize(tree: StorageNode, runtime_home: str) -> list[dict[str, Any]]:
    """Bytes per category, largest first. ``runtime/`` is split by its children
    (builds, toolchain, caches); every other top-level entry counts whole."""
    totals: dict[str, tuple[int, list[StorageNode]]] = {}

    def add(category: str, size: int, entry: StorageNode | None) -> None:
        current, entries = totals.get(category, (0, []))
        totals[category] = (current + size, entries + ([entry] if entry else []))

    for child in tree.get("children") or []:
        if same_path(child["path"], runtime_home) and child.get("children") is not None:
            for runtime_child in child["children"]:
                add(RUNTIME_CATEGORIES.get(runtime_child["name"], "runtime"), runtime_child["bytes"], runtime_child)
            # The folder itself and any entries the scan summed without listing.
            listed = sum(entry["bytes"] for entry in child["children"])
            add("runtime", max(0, child["bytes"] - listed), None)
            continue
        add("runtime" if same_path(child["path"], runtime_home) else _top_level_category(child), child["bytes"], child)
    add("other", (tree.get("hiddenChildren") or {}).get("bytes", 0), None)

    categories = []
    for category in CATEGORY_ORDER:
        size, entries = totals.get(category, (0, []))
        if size <= 0:
            continue
        paths = [entry["path"] for entry in sorted(entries, key=lambda entry: -entry["bytes"])]
        categories.append({"id": category, "bytes": size, "paths": paths})
    return sorted(categories, key=lambda category: -category["bytes"])


@dataclass(frozen=True)
class KnownInstance:
    """A runtime instance from the registry or its lock file."""

    id: str
    version: str
    client: str
    #: The instance's state folder (lock and startup files).
    dir: str
    logs_dir: str
    #: Holding a lock for a process that is alive: running, starting or hung.
    live: bool

    @property
    def label(self) -> str:
        return f"{self.client} {self.version}"


def annotate(
    tree: StorageNode,
    *,
    runtime_home: str,
    log_root: str,
    current_version: str | None,
    own_logs_dir: str | None,
    instances: Sequence[KnownInstance],
) -> dict[str, dict[str, Any]]:
    """Which runtime builds and log folders are still used. A build is in use
    when this runtime runs it or a live runtime does; a log folder when its
    runtime is live or is this one."""
    annotations: dict[str, dict[str, Any]] = {}
    versions = find_node(tree, os.path.join(runtime_home, "versions"))
    for build in (versions or {}).get("children") or []:
        if build["kind"] != "directory":
            continue
        if build["name"].startswith(REMOVING_PREFIX):
            annotations[build["path"]] = {"usage": "unused", "reason": "old-runtime"}
        elif build["name"] == current_version:
            annotations[build["path"]] = {"usage": "in-use", "reason": "current-runtime"}
        else:
            running = next((item for item in instances if item.live and item.version == build["name"]), None)
            annotations[build["path"]] = (
                {"usage": "in-use", "reason": "running-runtime", "label": running.label}
                if running
                else {"usage": "unused", "reason": "old-runtime"}
            )

    logs = find_node(tree, os.path.join(log_root, "runtime"))
    for folder in (logs or {}).get("children") or []:
        if folder["kind"] != "directory":
            continue
        owner = next((item for item in instances if same_path(item.logs_dir, folder["path"])), None)
        active = not folder["name"].startswith(REMOVING_PREFIX) and (
            (own_logs_dir is not None and same_path(own_logs_dir, folder["path"]))
            or bool(owner and owner.live)
        )
        annotation: dict[str, Any] = {
            "usage": "in-use" if active else "unused",
            "reason": "active-logs" if active else "inactive-logs",
        }
        if owner:
            annotation["label"] = owner.label
        annotations[folder["path"]] = annotation

    log_node = find_node(tree, log_root)
    if log_node:

        def rotated(node: StorageNode) -> None:
            if node["kind"] == "file" and ROTATED_LOG.search(node["name"]):
                annotations[node["path"]] = {"usage": "unused", "reason": "rotated-log"}

        _visit(log_node, rotated)
    return annotations


def total(nodes: Iterable[StorageNode]) -> int:
    return sum(node["bytes"] for node in nodes)
