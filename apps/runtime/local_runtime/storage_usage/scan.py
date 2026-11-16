"""A ``du``-style walk of one folder, for Settings → Storage.

Synchronous on purpose: callers run it in a worker thread (``service.py``),
where ``os.scandir`` is the fastest way through a few hundred thousand
entries. Nodes are plain dicts in the shape the desktop reads (camelCase).
"""

from __future__ import annotations

import os
import stat
from dataclasses import dataclass
from typing import Any

StorageNode = dict[str, Any]


@dataclass(frozen=True)
class ScanLimits:
    """How much of the tree a report keeps; everything is still summed."""

    #: Levels below the root whose entries are kept; deeper ones are only summed.
    max_depth: int = 4
    #: Entries kept per folder, largest first; the rest are summed as hidden.
    max_children: int = 40
    #: Upper bound on kept nodes across the whole tree.
    max_nodes: int = 6_000


DEFAULT_LIMITS = ScanLimits()


@dataclass
class ScanResult:
    tree: StorageNode
    total_bytes: int
    file_count: int


def node_kind(info: os.stat_result) -> str:
    if stat.S_ISDIR(info.st_mode):
        return "directory"
    if stat.S_ISLNK(info.st_mode):
        return "symlink"
    if stat.S_ISREG(info.st_mode):
        return "file"
    return "other"


def counted_bytes(info: os.stat_result, seen: set[tuple[int, int]]) -> int:
    """Allocated size, the way ``du`` counts it; hard links once.

    Sparse files and APFS clones read smaller than their length, and a folder
    counts only its own blocks. Windows reports no blocks, so there it is the
    length, as it is for a file a file system reports no blocks for.
    """
    if not stat.S_ISDIR(info.st_mode) and info.st_nlink > 1:
        key = (info.st_dev, info.st_ino)
        if key in seen:
            return 0
        seen.add(key)
    blocks = getattr(info, "st_blocks", None)
    if blocks is None or (blocks == 0 and stat.S_ISREG(info.st_mode)):
        return info.st_size
    return blocks * 512


def scan_tree(root: str, limits: ScanLimits = DEFAULT_LIMITS) -> ScanResult:
    seen: set[tuple[int, int]] = set()
    kept_nodes = 0

    def visit(path: str, info: os.stat_result, depth: int, keep: bool) -> StorageNode:
        nonlocal kept_nodes
        kind = node_kind(info)
        modified = info.st_mtime * 1000
        if kind != "directory":
            summary = {"bytes": counted_bytes(info, seen), "fileCount": 1, "modifiedAt": modified}
            return {"name": os.path.basename(path), "path": path, "kind": kind, **summary} if keep else summary

        partial = False
        try:
            # By name: a hard link is credited to the first folder that reaches
            # it, and scandir order is the file system's (hash order on ext4),
            # so an unsorted scan could move those bytes between scans and hosts.
            entries = sorted(os.scandir(path), key=lambda entry: entry.name)
        except OSError:
            entries = []
            partial = True
        keep_children = keep and depth < limits.max_depth and kept_nodes + len(entries) <= limits.max_nodes
        if keep_children:
            kept_nodes += len(entries)

        total = counted_bytes(info, seen)
        files = 0
        newest: float | None = modified
        kept: list[StorageNode] = []
        for entry in entries:
            try:
                child = visit(entry.path, entry.stat(follow_symlinks=False), depth + 1, keep_children)
            except OSError:
                # Removed mid-scan or unreadable: the folder is partial.
                partial = True
                continue
            total += child["bytes"]
            files += child["fileCount"]
            if child["modifiedAt"] is not None and (newest is None or child["modifiedAt"] > newest):
                newest = child["modifiedAt"]
            if child.get("partial"):
                partial = True
            if keep_children:
                kept.append(child)

        if not keep:
            return {"bytes": total, "fileCount": files, "modifiedAt": newest, "partial": partial}
        node: StorageNode = {
            "name": os.path.basename(path) or path,
            "path": path,
            "kind": kind,
            "bytes": total,
            "fileCount": files,
            "modifiedAt": newest,
        }
        if partial:
            node["partial"] = True
        if keep_children:
            kept.sort(key=lambda item: (-item["bytes"], item["name"]))
            node["children"] = kept[: limits.max_children]
            hidden = kept[limits.max_children :]
            if hidden:
                node["hiddenChildren"] = {"count": len(hidden), "bytes": sum(item["bytes"] for item in hidden)}
        return node

    tree = visit(root, os.lstat(root), 0, True)
    return ScanResult(tree=tree, total_bytes=tree["bytes"], file_count=tree["fileCount"])


def measure(path: str) -> tuple[int, int, float | None]:
    """A folder's whole size, file count and newest change, keeping nothing."""
    result = scan_tree(path, ScanLimits(max_depth=0, max_children=0, max_nodes=0))
    return result.total_bytes, result.file_count, result.tree["modifiedAt"]
