"""Process-wide MCP pool for global (user-level) servers.

One ``GlobalMcpService`` exists per runtime process. It owns the servers from
the global ``<user_data_dir>/mcp.json`` — previously merged into every
workspace's own pool, which meant one connection (and one stdio child) per
open workspace per global server. Workspaces hold a reference and union this
service's toolsets/tools into their own offering, minus aliases their own
config shadows (workspace wins).

Facts about this service carry the reserved scope id
:data:`~local_runtime.schemas.mcp_events.GLOBAL_MCP_SCOPE` instead of a
workspace id; the event sagas fan reactions out to every active workspace.

This is also the host for per-user-keyed runtime-default connections
(``DefaultsPoolManager``) — a separate keyed pool, so composite per-user
aliases never leak into tool listings or tracker events — and for the desktop's
hidden MCP host (``DesktopMcpHost``), whose connections each chat owns.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from collections.abc import Set as AbstractSet
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from local_runtime.mcp.connections import McpConnections
from local_runtime.mcp.defaults_pool import DefaultsPoolManager
from local_runtime.mcp.desktop import DesktopMcpHost
from local_runtime.mcp.lifecycle import (
    MCP_FORCE_PING_TIMEOUT_SECONDS,
    MCP_HEALTH_INTERVAL_SECONDS,
    MCPLifecycleManager,
    diff_raw_servers,
    parse_mcp_servers,
    read_mcp_json_file,
)
from local_runtime.mcp.tool_names import ServerToolNameViews
from local_runtime.runtime.periodic import PeriodicTask
from local_runtime.schemas.mcp_events import GLOBAL_MCP_SCOPE
from local_runtime.workspace.models import LocalToolBinding, McpAppToolInfo
from local_runtime.workspace.watch import SingleFileWatchLoop

if TYPE_CHECKING:
    from local_runtime.mcp.lifecycle import McpConnectionCallback

logger = structlog.get_logger(__name__)

# A single connect attempt during initialize/refresh is bounded so one
# black-holed server cannot stall startup or a refresh.
CONNECT_TIMEOUT_SECONDS = 15.0


class GlobalMcpService:
    """Owns the global mcp.json servers: connect once, share across workspaces."""

    def __init__(
        self,
        *,
        config_path: Path,
        mcp_error_callback: (
            Callable[[str, str, str], Awaitable[None]] | None
        ) = None,
        mcp_connection_callback: (
            McpConnectionCallback | None
        ) = None,
        config_changed_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self.config_path = config_path.resolve()
        self._config_changed_callback = config_changed_callback

        self._pool = McpConnections(on_state_change=self._on_pool_state_change)
        # Stable per server object: agents compare their toolsets by identity.
        self._server_views = ServerToolNameViews()
        self._lifecycle = MCPLifecycleManager(
            pool=self._pool,
            scope_id=GLOBAL_MCP_SCOPE,
            mcp_error_callback=mcp_error_callback,
            connection_callback=mcp_connection_callback,
        )
        # Per-user runtime-default connections: separate keyed pool so
        # composite aliases never appear in this service's discovery,
        # refresh diffs, or tracker fan-out.
        self.defaults = DefaultsPoolManager()
        # The desktop's hidden MCP host — a host capability owned by the user's
        # desktop app rather than by any workspace, so it is global too. Chats
        # hold their own connections to it (``DesktopMcpHost.for_chat``).
        self.desktop = DesktopMcpHost()
        self._watch_loop = SingleFileWatchLoop(
            self.config_path, on_change=self._on_config_change
        )
        self._health = PeriodicTask(
            name="mcp-health-global",
            interval_seconds=MCP_HEALTH_INTERVAL_SECONDS,
            tick=self.heal,
        )

        self._server_instances: dict[str, Any] = {}
        self._raw_server_configs: dict[str, Any] = {}
        self._required_aliases: set[str] = set()
        self._tools_by_name: dict[str, LocalToolBinding] = {}
        self._tool_ui_index: dict[str, McpAppToolInfo] = {}
        # Warning bookkeeping: parse/read problems reset on every config load;
        # connect failures are read off the pool (so a revived server's stale
        # "failed to connect" can't haunt every workspace); discovery warnings
        # are replaced wholesale on each rediscovery.
        self._warnings: list[str] = []
        self._discovery_warnings: list[str] = []
        self._refresh_lock = asyncio.Lock()
        self._pending_rediscovery: set[str] = set()
        self._streaming_probe: Callable[[], bool] | None = None
        self._init_task: asyncio.Task[None] | None = None
        self._needs_reconcile = False
        self._closed = False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def set_streaming_probe(self, probe: Callable[[], bool]) -> None:
        """Inject the runtime-wide "any chat streaming?" signal for the
        unforced health sweep's quiet guard (built before SessionManager)."""
        self._streaming_probe = probe

    def start(self) -> None:
        """Kick off initialization WITHOUT blocking the caller: startup must
        not stall on a slow MCP server. Workspaces built before init completes
        simply union in fewer tools; the ``McpServerConnected`` saga wave
        invalidates them once servers arrive."""
        if self._init_task is not None or self._closed:
            return
        self._init_task = asyncio.create_task(
            self._initialize(), name="global-mcp-init"
        )

    async def _initialize(self) -> None:
        try:
            # Ensure the watch root exists so writes are seen even on a
            # fresh install where <user_data_dir> hasn't been created yet.
            self.config_path.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            logger.warning(
                "Global MCP config dir could not be created",
                path=str(self.config_path.parent),
            )
        # Arm the watcher BEFORE the initial load: config writes landing
        # during the (potentially slow) initial connect window queue behind
        # _refresh_lock and reconcile right after — nothing is silently lost.
        self._watch_loop.start()
        async with self._refresh_lock:
            self._load_config()
            attempted = set(self._server_instances)
            await self._lifecycle.connect_bounded(
                self._server_instances,
                attempted,
                timeout=CONNECT_TIMEOUT_SECONDS,
                required_aliases=self._required_aliases,
            )
            await self._rediscover_tools()
        self._health.start()
        logger.info(
            "Global MCP service initialized",
            servers=sorted(self._server_instances),
            connected=sorted(self._pool.connected_aliases()),
        )

    async def close(self) -> None:
        """Idempotent teardown: cancel a still-running init before touching
        the pool, or a mid-flight connect could re-insert after close."""
        if self._closed:
            return
        self._closed = True
        init_task = self._init_task
        if init_task is not None and not init_task.done():
            init_task.cancel()
            await asyncio.gather(init_task, return_exceptions=True)
        await self._health.stop()
        await self._watch_loop.stop()
        await self._pool.close()
        await self.defaults.close()
        await self.desktop.close()

    # ------------------------------------------------------------------
    # Read API (consumed by the Workspace facade)
    # ------------------------------------------------------------------

    def configured_aliases(self) -> set[str]:
        return set(self._raw_server_configs)

    def connected_aliases(self) -> set[str]:
        return self._pool.connected_aliases()

    def get_server(self, alias: str) -> Any | None:
        """The live server for one alias (None when missing/dead)."""
        return self._pool.get(alias)

    def get_toolsets(self, *, exclude: AbstractSet[str] = frozenset()) -> list[Any]:
        """Live servers for agent toolsets, minus shadowed aliases, each with
        its tools named ``mcp__<server>__<tool>``."""
        return self._server_views.for_pool(self._pool, exclude=exclude)

    def tool_entries(self, *, exclude: AbstractSet[str] = frozenset()) -> list[dict[str, Any]]:
        """Tool-list rows (same shape as the workspace tool cache rows)."""
        return [
            {"alias": b.alias, "name": b.name, "description": b.description}
            for b in self._tools_by_name.values()
            if b.alias not in exclude
        ]

    def tool_bindings(self) -> dict[str, LocalToolBinding]:
        return dict(self._tools_by_name)

    def get_tool_ui_info(self, tool_name: str) -> McpAppToolInfo | None:
        return self._tool_ui_index.get(tool_name)

    @property
    def warnings(self) -> list[str]:
        failed = self._pool.failed_aliases() & set(self._server_instances)
        return [
            *self._warnings,
            *[
                f"{'Required' if alias in self._required_aliases else 'Optional'} "
                f"global MCP server '{alias}' failed to connect."
                for alias in sorted(failed)
            ],
            *self._discovery_warnings,
        ]

    # ------------------------------------------------------------------
    # Refresh / heal
    # ------------------------------------------------------------------

    async def refresh(self) -> bool:
        """Reload the global config; reconnect removed/added/CHANGED servers.

        Mirrors the workspace refresh: raw-dict comparison so e.g. a rotated
        Authorization header reconnects. Returns True when anything changed.
        """
        async with self._refresh_lock:
            old_raw = dict(self._raw_server_configs)
            self._load_config()
            removed, changed = diff_raw_servers(old_raw, self._raw_server_configs)
            await self._lifecycle.disconnect_servers(removed | changed)
            # A refresh only dials what THIS edit introduced (new/changed
            # aliases, loud first attempt). Known-down servers stay in the
            # pool, which retries them on its backoff — so any write to the
            # file, including a no-op rewrite, can't re-dial them early.
            fresh = (
                set(self._server_instances)
                - self._pool.connected_aliases()
                - self._pool.dead_aliases()
            )
            if fresh:
                await self._lifecycle.connect_bounded(
                    self._server_instances,
                    fresh,
                    timeout=CONNECT_TIMEOUT_SECONDS,
                    required_aliases=self._required_aliases,
                )
            newly_connected = fresh & self._pool.connected_aliases()
            if removed or changed or newly_connected:
                await self._rediscover_tools()
            # "Changed" means agent-visible change: a down server staying down
            # is not one — reporting it True would make every global write
            # (even a no-op rewrite) invalidate every workspace's agents.
            return bool(removed or changed or newly_connected)

    async def heal(self, *, force: bool = False) -> dict[str, bool]:
        """Ping and revive global connections, including servers whose first
        connect failed (the pool retries both on its backoff)."""
        if not self._closed and not self._watch_loop.is_running:
            # The watcher died (deleted/missing config dir, crashed task) —
            # it is the ONLY refresh trigger, so re-arm it. The reconcile of
            # missed edits happens below, AFTER the quiet guard (a refresh can
            # disconnect servers, which must not happen mid-tool-call); the
            # flag persists across sweeps so a re-arm during streaming still
            # reconciles on the first quiet sweep.
            self._watch_loop.start()
            if self._watch_loop.is_running:
                self._needs_reconcile = True
        if not force and self._streaming_probe is not None and self._streaming_probe():
            # Don't ping-probe (and possibly tear down) servers while any
            # chat is actively running tools; the pre-resume force heal
            # covers the parked-approval path.
            return {}
        if self._needs_reconcile:
            self._needs_reconcile = False
            await self.refresh()  # reconcile edits missed while the watcher was down
        async with self._refresh_lock:
            dead_before = self._pool.dead_aliases()
            results = await self._pool.check_health(
                force=force,
                timeout=MCP_FORCE_PING_TIMEOUT_SECONDS if force else 3.0,
            )
            revived = {alias for alias in dead_before if results.get(alias)}
            self._pending_rediscovery |= revived
            if self._pending_rediscovery:
                logger.info(
                    "Global MCP connections restored; rediscovering tools",
                    aliases=sorted(self._pending_rediscovery),
                )
                await self._rediscover_tools()
        # The per-user default connections ride the same sweep (their own
        # pool; results deliberately not merged — composite aliases stay
        # internal to the defaults manager). Same ping deadline as this sweep's
        # own pool: it is process-wide, so a busy server missing one 3s ping on
        # a *forced* sweep would tear down transports other chats are mid-call
        # on. Only `force` sweeps are affected -- they are the ones that ignore
        # backoff and probe everything.
        ping_timeout = MCP_FORCE_PING_TIMEOUT_SECONDS if force else 3.0
        try:
            await self.defaults.check_health(force=force, timeout=ping_timeout)
        except Exception:
            logger.warning("Default MCP health sweep failed", exc_info=True)
        return results

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _load_config(self) -> None:
        """(Re)read + parse the global config into instance/raw maps."""
        self._warnings = []
        self._server_instances = {}
        self._raw_server_configs = {}
        self._required_aliases = set()
        raw_data, read_warning = read_mcp_json_file(self.config_path, "global")
        if read_warning:
            self._warnings.append(read_warning)
        if raw_data is None:
            return
        try:
            server_set = parse_mcp_servers(raw_data, source=str(self.config_path))
        except Exception as exc:
            self._warnings.append(f"Failed to parse global MCP config: {exc}")
            return
        self._warnings.extend(server_set.warnings)
        self._server_instances = server_set.instances
        self._raw_server_configs = server_set.raw_by_alias
        self._required_aliases = set(server_set.parsed.required_aliases)

    async def _rediscover_tools(self) -> None:
        tools_by_name, ui_by_tool_name, warnings = (
            await self._lifecycle.discover_all_tools()
        )
        self._tools_by_name = tools_by_name
        self._tool_ui_index = ui_by_tool_name
        self._discovery_warnings = warnings
        self._pending_rediscovery = set()

    async def _on_config_change(self) -> None:
        changed = await self.refresh()
        if changed and self._config_changed_callback is not None:
            try:
                await self._config_changed_callback(GLOBAL_MCP_SCOPE)
            except Exception:
                logger.warning("Global MCP config-changed fan-out failed", exc_info=True)

    async def _on_pool_state_change(
        self, alias: str, state: str, error: str | None
    ) -> None:
        """Ride pool liveness transitions on the McpConnection signal
        vocabulary, exactly like the workspace pool does."""
        signal = {
            "lost": "disconnect_requested",
            "reconnecting": "connect_requested",
            "reconnected": "handshake_ok",
            "reconnect_failed": "handshake_error",
        }.get(state)
        if signal is None:
            return
        await self._lifecycle.notify_connection(alias, signal, error=error or "")
