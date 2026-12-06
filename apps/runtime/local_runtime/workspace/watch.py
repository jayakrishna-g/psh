"""Background config monitors built on ``watchfiles`` (event-driven, Rust-backed).

``WorkspaceWatchLoop`` watches one workspace's config surface and triggers
``Workspace.refresh()`` once per debounced batch:

  - ``<workspace>/.cairnly/mcp.json``, ``.mcp.json``, and ``mcp.json``
  - An explicitly configured MCP file (including outside the workspace)
  - ``<workspace>/.cairnly/Agents.md``
  - ``<workspace>/AGENTS.md``
  - ``<workspace>/CLAUDE.md``
  - ``<workspace>/.cairnly/agents/*.agent.md``
  - ``<workspace>/.cairnly/skills/**``
  - ``<workspace>/.agents/skills/**``
  - ``<user_data_dir>/skills/**``       (typically ``~/.cairnly/skills``)
  - ``<workspace>/.cairnly/permissions.json``
  - ``<user_data_dir>/permissions.json`` (typically ``~/.cairnly/permissions.json``)
  - ``~/.agents/skills/**``

The global ``<user_data_dir>/mcp.json`` is deliberately NOT here: the
process-wide ``GlobalMcpService`` owns that file via ``SingleFileWatchLoop``.

``SingleFileWatchLoop`` watches exactly one file — the global MCP service
uses it for ``<user_data_dir>/mcp.json``.

Each batch of file events from the isolated watcher produces one callback;
``watchfiles`` handles debouncing internally.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from enum import StrEnum
from pathlib import Path
from typing import Any

import structlog
from watchfiles import Change

from local_runtime.mcp.config import workspace_mcp_paths
from local_runtime.settings import data_dir
from local_runtime.watch_process import watch_in_process

logger = structlog.get_logger(__name__)

DEBOUNCE_MS = 500


class ConfigChangeKind(StrEnum):
    """What category of workspace config a watch batch touched.

    The watch loop classifies changed paths here — next to the tracked-path
    definitions — so consumers (``Workspace.refresh``) can do only the relevant
    work (e.g. skip the MCP reconnect dance for a skills-only edit) instead of
    treating every file event as a full config change.
    """

    mcp = "mcp"
    context = "context"  # Agents.md
    permissions = "permissions"
    skills = "skills"
    subagents = "subagents"


ALL_CONFIG_CHANGE_KINDS: frozenset[ConfigChangeKind] = frozenset(ConfigChangeKind)

OnConfigChanged = Callable[[frozenset[ConfigChangeKind]], Awaitable[None]]


def _stat_key(path: Path) -> tuple[int, int, int] | None:
    """What changes when a path is written, replaced or removed (symlinks followed)."""
    try:
        stat = path.stat()
    except OSError:
        return None
    return (stat.st_mtime_ns, stat.st_size, stat.st_ino)


class _AWatchLoop:
    """Skeleton for a process-isolated background watcher.

    Owns the task lifecycle (idempotent ``start``, bounded ``stop``, debounce);
    subclasses define what to watch and how to react via
    :meth:`_watch_roots`, :meth:`_is_tracked`, and :meth:`_handle_batch`.
    """

    _TASK_NAME = "config-watch"

    def __init__(self, *, debounce_ms: int = DEBOUNCE_MS) -> None:
        self._debounce_ms = debounce_ms
        self._task: asyncio.Task[None] | None = None
        # The tracked config as its consumer loaded it (``mark_loaded``).
        self._loaded_fingerprint: object | None = None

    # -- subclass hooks -------------------------------------------------

    def _watch_roots(self) -> list[Path]:
        """Existing directories that, watched recursively, cover every tracked path."""
        raise NotImplementedError

    def _is_tracked(self, change: Change, path: str) -> bool:
        raise NotImplementedError

    def _process_options(self) -> dict[str, Any]:
        raise NotImplementedError

    async def _handle_batch(self, changes: set[tuple[Change, str]]) -> None:
        raise NotImplementedError

    def _start_log_fields(self) -> dict[str, Any]:
        return {}

    def _fingerprint(self) -> object | None:
        """A cheap snapshot of every tracked path; ``None`` always reconciles."""
        return None

    # -- readiness ----------------------------------------------------------

    async def mark_loaded(self) -> None:
        """Record the tracked config its consumer is about to load.

        The watcher's first readiness reconciles what changed before it was
        watching. When nothing has, that reconcile would only reload what was
        just loaded and rebuild every chat agent built from it.
        """
        self._loaded_fingerprint = await asyncio.to_thread(self._fingerprint)

    async def _unchanged_since_loaded(self) -> bool:
        # One use: a watcher restarted after an error always reconciles.
        loaded, self._loaded_fingerprint = self._loaded_fingerprint, None
        return loaded is not None and loaded == await asyncio.to_thread(self._fingerprint)

    # -- lifecycle --------------------------------------------------------

    def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._task = asyncio.create_task(self._run(), name=self._TASK_NAME)

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
            self._task = None

    @property
    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()

    async def _run(self) -> None:
        roots = await asyncio.to_thread(self._watch_roots)
        if not roots:
            logger.warning("Watch loop: no roots to watch", task=self._TASK_NAME)
            return
        logger.info(
            "Watch loop starting",
            task=self._TASK_NAME,
            roots=[str(r) for r in roots],
            **self._start_log_fields(),
        )
        while True:
            try:
                async with watch_in_process({
                    "mode": "config", "roots": [str(root) for root in roots],
                    "debounce": self._debounce_ms, **self._process_options(),
                }) as messages:
                    async for message in messages:
                        if message.get("ready") and await self._unchanged_since_loaded():
                            continue
                        resync = message.get("resync") or message.get("ready")
                        changes = {
                            (Change(change), path) for change, path in message.get("changes", [])
                            if self._is_tracked(Change(change), path)
                        }
                        if resync:
                            changes = set()
                        if changes or resync:
                            try:
                                await self._handle_batch(changes)
                            except Exception:
                                logger.warning("Config change callback failed", exc_info=True)
            except Exception:
                logger.warning("Watch loop error", task=self._TASK_NAME, exc_info=True)
            await asyncio.sleep(2)


class WorkspaceWatchLoop(_AWatchLoop):
    """Background asyncio task that watches workspace + global config files."""

    _TASK_NAME = "workspace-watch"

    def __init__(
        self,
        *,
        workspace_root: Path,
        mcp_config_path: Path | None = None,
        user_data_dir: Path | None = None,
        on_change: OnConfigChanged,
        debounce_ms: int = DEBOUNCE_MS,
    ) -> None:
        super().__init__(debounce_ms=debounce_ms)
        self.workspace_root = workspace_root.resolve()
        self.user_data_dir = (user_data_dir or data_dir()).resolve()
        self.mcp_config_path = (
            (self.workspace_root / mcp_config_path).resolve()
            if mcp_config_path is not None
            else self.workspace_root / ".cairnly" / "mcp.json"
        )
        self._on_change = on_change

        # Tracked paths, grouped by the category consumers act on.
        self._files_by_kind: dict[ConfigChangeKind, set[Path]] = {
            ConfigChangeKind.mcp: set(workspace_mcp_paths(
                self.workspace_root, self.mcp_config_path
            )),
            ConfigChangeKind.context: {
                self.workspace_root / "AGENTS.md",
                self.workspace_root / ".cairnly" / "Agents.md",
                # Keep in sync with workspace._CONTEXT_FILE_NAMES for prompt §3.
                self.workspace_root / "CLAUDE.md",
            },
            ConfigChangeKind.permissions: {
                self.workspace_root / ".cairnly" / "permissions.json",
                self.user_data_dir / "permissions.json",
            },
        }
        self._tracked_files: set[Path] = set().union(*self._files_by_kind.values())
        self._tracked_dirs: tuple[Path, ...] = (
            self.workspace_root / ".cairnly" / "skills",
            self.workspace_root / ".agents" / "skills",
            self.user_data_dir / "skills",
            Path.home() / ".agents" / "skills",
        )

    def _fingerprint(self) -> object | None:
        """Every tracked file's identity and every tracked directory's tree."""
        entries: list[tuple[str, tuple[int, int, int] | None]] = [
            (str(path), _stat_key(path)) for path in sorted(self._tracked_files)
        ]
        for root in (*self._tracked_dirs, self.workspace_root / ".cairnly" / "agents"):
            entries.append((str(root), _stat_key(root)))
            for directory, dirnames, filenames in os.walk(root):
                dirnames.sort()
                for name in (*dirnames, *sorted(filenames)):
                    path = os.path.join(directory, name)
                    entries.append((path, _stat_key(Path(path))))
        return tuple(entries)

    def _watch_roots(self) -> list[Path]:
        candidates: list[Path] = [self.workspace_root]
        # A custom file may live outside the workspace or not exist yet.
        for path in self._files_by_kind[ConfigChangeKind.mcp]:
            parent = path.parent
            while not parent.is_dir() and parent != parent.parent:
                parent = parent.parent
            if not any(parent.is_relative_to(root) for root in candidates):
                candidates.append(parent)
        if self.user_data_dir.is_dir():
            candidates.append(self.user_data_dir)
        agents_home = Path.home() / ".agents"
        if agents_home.is_dir():
            candidates.append(agents_home)
        return [p for p in candidates if p.is_dir()]

    def _classify(self, path: Path) -> ConfigChangeKind | None:
        """Map a changed path to its config category (None = untracked)."""
        for kind, files in self._files_by_kind.items():
            if path in files:
                return kind
        subagents_dir = self.workspace_root / ".cairnly" / "agents"
        if path == subagents_dir or path.is_relative_to(subagents_dir):
            return ConfigChangeKind.subagents
        for d in self._tracked_dirs:
            try:
                path.relative_to(d)
                return ConfigChangeKind.skills
            except ValueError:
                continue
        return None

    def _is_tracked(self, change: Change, path: str) -> bool:
        return self._classify(Path(path)) is not None

    def _process_options(self) -> dict[str, Any]:
        return {
            "files": [str(path) for path in self._tracked_files],
            "directories": [str(path) for path in (
                *self._tracked_dirs, self.workspace_root / ".cairnly" / "agents",
            )],
        }

    async def _handle_batch(self, changes: set[tuple[Change, str]]) -> None:
        kinds = frozenset(
            kind
            for _, path in changes
            if (kind := self._classify(Path(path))) is not None
        )
        # Readiness and overflow reconcile changes missed before/during setup.
        await self._on_change(kinds or ALL_CONFIG_CHANGE_KINDS)

    def _start_log_fields(self) -> dict[str, Any]:
        return {
            "tracked_files": [str(p) for p in self._tracked_files],
            "tracked_dirs": [str(p) for p in self._tracked_dirs],
        }


class SingleFileWatchLoop(_AWatchLoop):
    """Watch exactly one file and invoke ``on_change`` per debounced batch.

    The parent directory is the watch root, so the file may not exist yet —
    creation, modification, and deletion all fire. If the parent directory
    itself is missing at ``start()``, the loop logs and idles (callers that
    need guaranteed pickup should create the directory first).
    """

    _TASK_NAME = "single-file-watch"

    def __init__(
        self,
        path: Path,
        *,
        on_change: Callable[[], Awaitable[None]],
        debounce_ms: int = DEBOUNCE_MS,
    ) -> None:
        super().__init__(debounce_ms=debounce_ms)
        self.path = path.resolve()
        self._on_change = on_change

    def _watch_roots(self) -> list[Path]:
        parent = self.path.parent
        return [parent] if parent.is_dir() else []

    def _is_tracked(self, change: Change, path: str) -> bool:
        return Path(path) == self.path

    def _process_options(self) -> dict[str, Any]:
        return {"files": [str(self.path)], "recursive": False}

    async def _handle_batch(self, changes: set[tuple[Change, str]]) -> None:
        await self._on_change()

    def _start_log_fields(self) -> dict[str, Any]:
        return {"path": str(self.path)}


# Backwards-compat re-export so callers importing the typedef keep working.
__all__ = [
    "ALL_CONFIG_CHANGE_KINDS",
    "ConfigChangeKind",
    "DEBOUNCE_MS",
    "OnConfigChanged",
    "SingleFileWatchLoop",
    "WorkspaceWatchLoop",
]
