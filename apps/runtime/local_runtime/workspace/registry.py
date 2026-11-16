"""LRU + TTL cache of ``Workspace`` instances, keyed by ``workspace_id``.

Each registered workspace has at most one ``Workspace`` instance; chats in the
same workspace share it. Eviction calls ``Workspace.close()`` which shuts down
the MCP pool and the watch loop.
"""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog

from local_runtime.runtime.periodic import PeriodicTask

if TYPE_CHECKING:
    from local_runtime.auth.facade import AuthFacade
    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.mcp.lifecycle import McpConnectionCallback

logger = structlog.get_logger(__name__)

MAX_WORKSPACES = 10
TTL_SECONDS = 30 * 60  # 30 minutes idle
STALE_SWEEP_INTERVAL_SECONDS = 60.0


class WorkspaceRegistry:
    """Singleton-style cache of ``Workspace`` instances.

    Thread-safe via ``asyncio.Lock``. Entries are evicted by LRU when the cache
    exceeds ``max_size``, and by TTL when idle too long. Eviction calls
    ``Workspace.close()``.
    """

    def __init__(
        self,
        *,
        auth: AuthFacade,
        llm_registry: LlmRegistry,
        max_size: int = MAX_WORKSPACES,
        ttl_seconds: float = TTL_SECONDS,
        stale_sweep_interval_seconds: float = STALE_SWEEP_INTERVAL_SECONDS,
        mcp_error_callback: (
            Callable[[str, str, str], Awaitable[None]] | None
        ) = None,
        watch_callback: Callable[[str], Awaitable[None]] | None = None,
        mcp_connection_callback: (
            McpConnectionCallback | None
        ) = None,
        global_mcp: Any | None = None,  # GlobalMcpService
    ) -> None:
        self._auth = auth
        self._global_mcp = global_mcp
        self._llm_registry = llm_registry
        self._max_size = max_size
        self._ttl_seconds = ttl_seconds
        self._cache: OrderedDict[str, _CacheEntry] = OrderedDict()
        self._lock = asyncio.Lock()
        # In-flight builds, so concurrent callers share one Workspace creation
        # (and one set of MCP server spawns) instead of racing.
        self._building: dict[str, asyncio.Task[Any]] = {}
        self._mcp_error_callback = mcp_error_callback
        self._watch_callback = watch_callback
        self._mcp_connection_callback = mcp_connection_callback
        self._stale_sweep = PeriodicTask(
            name="workspace-stale-sweep",
            interval_seconds=stale_sweep_interval_seconds,
            tick=self._evict_stale,
        )

    def start_stale_sweep(self) -> None:
        """Start the periodic TTL sweep (idempotent). Without it, idle
        workspaces would only ever be re-checked when a NEW workspace was
        created — MCP server processes and watch loops could linger forever."""
        self._stale_sweep.start()

    async def stop_stale_sweep(self) -> None:
        await self._stale_sweep.stop()

    async def get_or_create(
        self,
        *,
        workspace_id: str,
        workspace_root: Path,
        gateway_url: str | None,
        mcp_config_path: Path | None = None,
        user_data_dir: Path | None = None,
    ) -> Any:  # Returns Workspace; Any to avoid circular import.
        """Return an existing workspace or create a new one.

        Single-flighted: concurrent callers for the same id await one build
        instead of each constructing a Workspace and racing to cache it. That
        matters because ``initialize()`` spawns the workspace's MCP servers, so
        losing the race meant spawning a whole set of child processes just to
        close them again. With warm-up (a chat open starts the build while the
        user's first message lands moments later) that race is the common case
        rather than an exotic one.
        """
        async with self._lock:
            entry = self._cache.get(workspace_id)
            if entry is not None:
                entry.last_access = time.monotonic()
                self._cache.move_to_end(workspace_id)
                return entry.workspace

            inflight = self._building.get(workspace_id)
            if inflight is None:
                inflight = asyncio.create_task(
                    self._create_and_cache(
                        workspace_id=workspace_id,
                        workspace_root=workspace_root,
                        gateway_url=gateway_url,
                        mcp_config_path=mcp_config_path,
                        user_data_dir=user_data_dir,
                    )
                )
                self._building[workspace_id] = inflight

        # Awaited outside the lock so waiters don't block the registry, and
        # shielded so one caller's cancellation (e.g. a warm-up dropped at
        # shutdown) can't abort a build other callers are waiting on.
        return await asyncio.shield(inflight)

    async def _create_and_cache(
        self,
        *,
        workspace_id: str,
        workspace_root: Path,
        gateway_url: str | None,
        mcp_config_path: Path | None,
        user_data_dir: Path | None,
    ) -> Any:
        from local_runtime.workspace.workspace import Workspace

        try:
            workspace = Workspace(
                workspace_id=workspace_id,
                workspace_root=workspace_root,
                gateway_url=gateway_url,
                auth=self._auth,
                llm_registry=self._llm_registry,
                mcp_config_path=mcp_config_path,
                user_data_dir=user_data_dir,
                mcp_error_callback=self._mcp_error_callback,
                watch_callback=self._watch_callback,
                mcp_connection_callback=self._mcp_connection_callback,
                global_mcp=self._global_mcp,
            )
            await workspace.initialize()

            async with self._lock:
                existing = self._cache.get(workspace_id)
                if existing is not None:
                    await workspace.close()
                    existing.last_access = time.monotonic()
                    self._cache.move_to_end(workspace_id)
                    return existing.workspace

                self._cache[workspace_id] = _CacheEntry(workspace=workspace)
                self._cache.move_to_end(workspace_id)
                await self._evict_overflow()

            return workspace
        finally:
            # Cleared last so a failed build is retried by the next caller
            # instead of replaying the same exception forever.
            async with self._lock:
                self._building.pop(workspace_id, None)

    async def get(self, workspace_id: str) -> Any | None:
        """Return an existing workspace without creating one."""
        async with self._lock:
            entry = self._cache.get(workspace_id)
            if entry is not None:
                entry.last_access = time.monotonic()
                self._cache.move_to_end(workspace_id)
                return entry.workspace
        return None

    async def dispose(self, workspace_id: str) -> bool:
        """Remove and close one workspace. Returns True if anything was disposed."""
        async with self._lock:
            entry = self._cache.pop(workspace_id, None)
        if entry is None:
            return False
        await self._safe_close(entry.workspace)
        return True

    async def close_all(self) -> None:
        async with self._lock:
            entries = list(self._cache.values())
            self._cache.clear()
        for entry in entries:
            await self._safe_close(entry.workspace)

    @property
    def size(self) -> int:
        return len(self._cache)

    def active_workspace_ids(self) -> list[str]:
        return list(self._cache.keys())

    async def _evict_overflow(self) -> None:
        while len(self._cache) > self._max_size:
            # Never LRU-evict a workspace with attached chat agents: a chat
            # parked in WAITING_FOR_APPROVAL keeps its workspace untouched for
            # hours, making it the LRU-oldest by construction — closing it tears
            # the MCP pool out from under the parked turn (mirrors the TTL guard
            # in _evict_stale).
            victim_id = next(
                (
                    workspace_id
                    for workspace_id, entry in self._cache.items()
                    if not getattr(entry.workspace, "has_attached_chat_agents", False)
                ),
                None,
            )
            if victim_id is None:
                logger.warning(
                    "Workspace cache over capacity but every workspace has "
                    "attached chats; skipping LRU eviction",
                    size=len(self._cache),
                    max_size=self._max_size,
                )
                return
            entry = self._cache.pop(victim_id)
            logger.info("Evicting workspace (LRU)", workspace_id=victim_id)
            asyncio.create_task(self._safe_close(entry.workspace))

    async def _evict_stale(self) -> None:
        now = time.monotonic()
        stale_ids: list[str] = []
        async with self._lock:
            for workspace_id in list(self._cache):
                entry = self._cache[workspace_id]
                if now - entry.last_access > self._ttl_seconds:
                    if getattr(entry.workspace, "has_attached_chat_agents", False):
                        entry.last_access = now
                        self._cache.move_to_end(workspace_id)
                        continue
                    stale_ids.append(workspace_id)
        # Evict one victim at a time: revalidate -> pop -> close. Selection
        # released the lock, so each victim is re-validated under the lock
        # before popping — a concurrent get()/attach may have REVIVED it in the
        # window, and closing a just-handed-out workspace would tear its MCP
        # pool out from under the caller (CR-002). Un-popped victims stay in
        # the cache for close_all.
        for workspace_id in stale_ids:
            async with self._lock:
                entry = self._cache.get(workspace_id)
                if entry is None:
                    continue
                if (
                    time.monotonic() - entry.last_access <= self._ttl_seconds
                    or getattr(entry.workspace, "has_attached_chat_agents", False)
                ):
                    continue  # revived since selection — leave it alone
                self._cache.pop(workspace_id)
            logger.info("Evicting workspace (TTL)", workspace_id=workspace_id)
            # Shield the close from a mid-close sweep cancellation (shutdown),
            # AND await the shielded task on cancellation so the sweep does not
            # unwind — and stop_stale_sweep() does not return — while the close
            # is still in flight (CR-003). A detached close could otherwise be
            # killed by loop teardown, leaking MCP/watch resources.
            close_task = asyncio.create_task(self._safe_close(entry.workspace))
            try:
                await asyncio.shield(close_task)
            except asyncio.CancelledError:
                await close_task  # _safe_close swallows close errors
                raise

    @staticmethod
    async def _safe_close(workspace: Any) -> None:
        try:
            await workspace.close()
        except Exception:
            logger.warning("Error closing evicted workspace", exc_info=True)


class _CacheEntry:
    __slots__ = ("workspace", "last_access")

    def __init__(self, workspace: Any) -> None:
        self.workspace = workspace
        self.last_access = time.monotonic()
