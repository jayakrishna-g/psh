"""Per-project settings: one JSON document per workspace, beside its chats.

Stored at ``<data dir>/workspaces/<workspace_id>/settings.json`` — the same
per-workspace directory that already holds its chats, scratchpad and memory.
Clients own the keys they write (Desktop writes the project's ``label`` and
``appearance``); the document is deliberately open so project-level settings
such as context or defaults can be added later without a migration. Writes
merge top-level keys, so one client's update never drops another's.

A worktree starts from a copy of its source project's document, keeping its
own name.
"""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

SETTINGS_FILE = "settings.json"
SETTINGS_VERSION = 1
MAX_SETTINGS_BYTES = 64 * 1024

#: Keys that describe one workspace rather than its project; a worktree
#: importing its source's settings keeps its own.
WORKSPACE_OWN_KEYS = frozenset({"label"})

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(path: Path) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(str(path), threading.Lock())


def project_settings_path(data_root: Path, workspace_id: str) -> Path:
    return data_root / "workspaces" / workspace_id / SETTINGS_FILE


def _read(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("Ignoring unreadable project settings", path=str(path))
        return {}
    return value if isinstance(value, dict) else {}


def _write(path: Path, settings: dict[str, Any]) -> dict[str, Any]:
    document = {**settings, "version": SETTINGS_VERSION}
    encoded = json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    if len(encoded.encode("utf-8")) > MAX_SETTINGS_BYTES:
        raise ValueError("Project settings are too large")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".settings.", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise
    return document


def read_project_settings(data_root: Path, workspace_id: str) -> dict[str, Any]:
    """The stored document, or ``{}`` when the project has none yet."""
    return _read(project_settings_path(data_root, workspace_id))


def merge_project_settings(
    data_root: Path, workspace_id: str, patch: dict[str, Any]
) -> dict[str, Any]:
    """Shallow merge: each top-level key in ``patch`` replaces the stored value,
    and a ``None`` value removes the key. Returns the stored document."""
    path = project_settings_path(data_root, workspace_id)
    with _lock_for(path):
        current = _read(path)
        for key, value in patch.items():
            if key == "version":
                continue
            if value is None:
                current.pop(key, None)
            else:
                current[key] = value
        return _write(path, current)


def import_project_settings(
    data_root: Path, source_workspace_id: str, target_workspace_id: str
) -> bool:
    """Give a new worktree its source project's settings. Settings the target
    already has (a reopened registration) are kept. Returns whether it copied."""
    target = project_settings_path(data_root, target_workspace_id)
    with _lock_for(target):
        if target.exists():
            return False
        source = read_project_settings(data_root, source_workspace_id)
        inherited = {
            key: value
            for key, value in source.items()
            if key not in WORKSPACE_OWN_KEYS and key != "version"
        }
        if not inherited:
            return False
        _write(target, inherited)
        return True


def absorb_project_settings(
    data_root: Path, source_workspace_id: str, target_workspace_id: str
) -> bool:
    """Fold a duplicate registration's settings into the one that survives it.
    Keys the survivor already has win; the rest are carried over. Returns
    whether anything was added."""
    target = project_settings_path(data_root, target_workspace_id)
    with _lock_for(target):
        current = _read(target)
        missing = {
            key: value
            for key, value in read_project_settings(data_root, source_workspace_id).items()
            if key != "version" and key not in current
        }
        if not missing:
            return False
        _write(target, {**missing, **current})
        return True
