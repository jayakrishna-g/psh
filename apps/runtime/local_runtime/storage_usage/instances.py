"""The runtime instances on this computer, as far as Storage needs them: which
build each runs, where its logs are, and whether it is live. A build or log
folder of a live instance is never removed.

Read from the registry clients write (``registry/instances/<id>.json``) and
from lock files, which every running instance holds, in this layout and the
older ones.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psutil

from local_runtime.runtime.process_identity import recorded_process_matches
from local_runtime.storage_usage.classify import KnownInstance, same_path

LOCK_NAME = "runtime.lock"
#: Older layouts nest instances this deep under ``runtime-instances``.
_LEGACY_LOCK_DEPTH = 6


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def lock_is_live(lock: dict[str, Any] | None) -> bool:
    """A lock whose process is alive. When the process can't be told apart
    from a reused pid, it counts as live: removing too little is the safe side."""
    if lock is None:
        return False
    pid = lock.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        process = psutil.Process(pid)
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        return False
    except psutil.Error:
        return True
    try:
        return recorded_process_matches(process, lock) is not False
    except psutil.Error:
        return True


def _registry_records(runtime_home: Path) -> Iterator[dict[str, Any]]:
    for folder in (runtime_home / "registry" / "instances", runtime_home / "registry"):
        try:
            names = sorted(entry.name for entry in os.scandir(folder) if entry.name.endswith(".json"))
        except OSError:
            continue
        for name in names:
            record = _read_json(folder / name)
            paths = (record or {}).get("paths")
            if (
                record
                and record.get("schemaVersion") == 1
                and isinstance(record.get("instanceId"), str)
                and isinstance(record.get("runtimeVersion"), str)
                and isinstance(paths, dict)
                and isinstance(paths.get("instanceDir"), str)
                and isinstance(paths.get("logDir"), str)
            ):
                yield record


def _lock_files(root: Path, depth: int) -> Iterator[Path]:
    """Lock files at most ``depth`` folders below ``root``."""
    if depth < 0:
        return
    try:
        entries = list(os.scandir(root))
    except OSError:
        return
    for entry in entries:
        if entry.name == LOCK_NAME and entry.is_file(follow_symlinks=False):
            yield Path(entry.path)
        elif entry.is_dir(follow_symlinks=False):
            yield from _lock_files(Path(entry.path), depth - 1)


def known_instances(runtime_home: Path, log_root: Path, legacy_home: Path | None = None) -> list[KnownInstance]:
    instances: list[KnownInstance] = []

    def seen(directory: str) -> bool:
        return any(same_path(item.dir, directory) for item in instances)

    for record in _registry_records(runtime_home):
        paths = record["paths"]
        if seen(paths["instanceDir"]):
            continue
        lock_path = paths.get("lockPath") if isinstance(paths.get("lockPath"), str) else None
        lock = _read_json(Path(lock_path or os.path.join(paths["instanceDir"], LOCK_NAME)))
        instances.append(
            KnownInstance(
                id=record["instanceId"],
                version=record["runtimeVersion"],
                client=str(record.get("client") or "unknown"),
                dir=paths["instanceDir"],
                logs_dir=paths["logDir"],
                live=lock_is_live(lock),
            )
        )

    # Instances no record names: `instances/<id>/runtime.lock`, and older
    # layouts under `runtime-instances/…` here and in the old runtime folder.
    roots: list[tuple[Path, int]] = [(runtime_home / "instances", 1), (runtime_home / "runtime-instances", _LEGACY_LOCK_DEPTH)]
    if legacy_home is not None:
        roots.append((legacy_home / "runtime-instances", _LEGACY_LOCK_DEPTH))
    for root, depth in roots:
        for lock_path in _lock_files(root, depth):
            directory = str(lock_path.parent)
            if seen(directory):
                continue
            lock = _read_json(lock_path) or {}
            instance_id = str(lock.get("runtime_instance_id") or lock_path.parent.name)
            instances.append(
                KnownInstance(
                    id=instance_id,
                    version=str(lock.get("version") or ""),
                    client=str(lock.get("client_id") or "unknown"),
                    dir=directory,
                    logs_dir=str(log_root / "runtime" / instance_id),
                    live=lock_is_live(lock),
                )
            )
    return instances
