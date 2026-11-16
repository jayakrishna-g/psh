"""Demand-driven filesystem notifications; snapshots still use the HTTP API."""

from __future__ import annotations

import asyncio
import subprocess
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import structlog
from watchfiles import Change

from local_runtime.watch_process import watch_in_process

logger = structlog.get_logger(__name__)
MAX_CHANGED_PATHS = 256


def change_payload(root: Path, changes: set[tuple[Change, str]]) -> dict[str, Any]:
    paths: set[str] = set()
    path_bytes = 0
    for _, path in changes:
        try:
            # Do not resolve symlinks: even a link pointing outside the workspace
            # is a workspace entry, but its target must never appear on the wire.
            relative = Path(path).relative_to(root).as_posix()
        except ValueError:
            continue
        if relative not in paths:
            path_bytes += len(relative.encode("utf-8"))
        paths.add("" if relative == "." else relative)
        if len(paths) > MAX_CHANGED_PATHS or path_bytes > 32_768:
            return {"paths": [], "resync": True}
    return {"paths": sorted(paths), "resync": False}


def external_git_directories(root: Path) -> tuple[Path, ...]:
    """Resolve linked-worktree metadata off-loop; Git is optional for Files."""
    try:
        result = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--absolute-git-dir", "--git-common-dir"],
            capture_output=True,
            text=True,
            timeout=3,
            check=True,
        )
        directories = {(root / line).resolve() for line in result.stdout.splitlines() if line}
        return tuple(
            path for path in directories if path.is_dir() and not path.is_relative_to(root)
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return ()


def external_git_scope(
    changes: set[tuple[Change, str]], directories: tuple[Path, ...]
) -> str | None:
    scope = None
    for _, name in changes:
        path = Path(name)
        for directory in directories:
            try:
                relative = path.relative_to(directory).as_posix()
            except ValueError:
                continue
            if relative.endswith(".lock") or relative.startswith(("objects/", "logs/")):
                continue
            if relative == "index":
                scope = scope or "index"
            elif relative in {
                "HEAD",
                "packed-refs",
                "config",
                "config.worktree",
                "shallow",
                "info/exclude",
            } or relative.startswith(("refs/", "rebase-", "MERGE_", "CHERRY_PICK_", "REVERT_")):
                return "all"
    return scope


@dataclass
class _Watch:
    root: Path
    clients: set[str] = field(default_factory=set)
    task: asyncio.Task[None] | None = None


class FilesystemWatchService:
    """One OS watcher per requested workspace, shared by connected consumers.

    Callers resolve roots from the registered workspace store, never from a
    client-supplied path. Each notification goes only to subscribed socket IDs.
    There is no index scan, agent construction, or file content in this stream.
    """

    def __init__(
        self,
        emit: Callable[[str, dict[str, Any]], Awaitable[None]],
        connected: Callable[[str], bool] = lambda _sid: True,
    ) -> None:
        self._emit = emit
        self._connected = connected
        self._watches: dict[str, _Watch] = {}
        self._lock = asyncio.Lock()
        self._closed = False

    async def subscribe(self, sid: str, workspace_id: str, root: Path) -> None:
        async with self._lock:
            if self._closed or not self._connected(sid):
                return
            watch = self._watches.get(workspace_id)
            if watch is None:
                watch = _Watch(root=root, clients={sid})
                self._watches[workspace_id] = watch
                watch.task = asyncio.create_task(self._run(workspace_id, watch))
            else:
                watch.clients.add(sid)
                # Reopening and reconnecting must cover changes missed while
                # unsubscribed, including when another client kept watching.
                await self._emit(sid, {"workspace_id": workspace_id, "paths": [], "resync": True})

    async def unsubscribe(self, sid: str, workspace_id: str | None = None) -> None:
        async with self._lock:
            for key, watch in list(self._watches.items()):
                if workspace_id is not None and key != workspace_id:
                    continue
                watch.clients.discard(sid)
                if not watch.clients:
                    del self._watches[key]
                    await self._stop(watch)

    async def close(self) -> None:
        async with self._lock:
            self._closed = True
            watches, self._watches = self._watches, {}
            await asyncio.gather(*(self._stop(watch) for watch in watches.values()))

    @staticmethod
    async def _stop(watch: _Watch) -> None:
        if watch.task is not None:
            watch.task.cancel()
            await asyncio.gather(watch.task, return_exceptions=True)

    async def _run(self, workspace_id: str, subscription: _Watch) -> None:
        while True:
            try:
                async with watch_in_process({
                    "mode": "filesystem", "roots": [str(subscription.root)], "debounce": 1000,
                }) as messages:
                    async for payload in messages:
                        if payload.pop("ready", False) or payload.get("resync"):
                            payload = {"paths": [], "resync": True}
                        for sid in tuple(subscription.clients):
                            await self._emit(sid, {"workspace_id": workspace_id, **payload})
            except Exception:
                logger.warning(
                    "Filesystem watcher interrupted", workspace_id=workspace_id, exc_info=True
                )
            # Deleted roots and helper failures can recover with the same socket.
            await asyncio.sleep(2)
