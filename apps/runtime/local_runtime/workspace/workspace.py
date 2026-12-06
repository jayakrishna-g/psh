"""Slim shared workspace container.

A single ``Workspace`` exists per ``workspace_id``. It owns resources that
should be shared across every chat in that workspace:

- A user-MCP connection pool (so user MCP servers from ``.cairnly/mcp.json`` aren't
  restarted per chat).
- The skills toolset (one filesystem scan, shared).
- A shared runtime LLM registry for model/provider calls.
- Cached ``AGENTS.md``, ``.cairnly/Agents.md``, and ``CLAUDE.md`` content.
- A ``WorkspaceWatchLoop`` that reloads the above on file change.
- Weak references to attached ``ChatAgent`` instances so refresh() can
  invalidate them.

The agent itself (``pydantic_ai.Agent``, capabilities, harness backend) lives
in ``ChatAgent`` — one per chat. This object holds only what's safe to share.
"""

from __future__ import annotations

import asyncio
import json
import weakref
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog

from local_runtime.auth.facade import AuthFacade
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.harness.tools.ask_user import build_ask_user_toolset
from local_runtime.mcp.config import ParsedMCPConfig, workspace_mcp_paths
from local_runtime.mcp.connections import McpConnections
from local_runtime.mcp.lifecycle import (
    MCP_FORCE_PING_TIMEOUT_SECONDS,
    MCP_HEALTH_INTERVAL_SECONDS,
    MCPLifecycleManager,
    diff_raw_servers,
    load_mcp_sources,
)
from local_runtime.mcp.tool_names import ServerToolNameViews
from local_runtime.persistence.files.file_layout import workspace_memory_dir
from local_runtime.persistence.workspace.workspace_memory import migrate_legacy_memory
from local_runtime.runtime.host_profile import command_shell, host_os
from local_runtime.runtime.periodic import PeriodicTask
from local_runtime.schemas.common import ClientContext
from local_runtime.settings import runtime_install_root
from local_runtime.workspace.capabilities import CapabilityRegistry
from local_runtime.workspace.models import LocalToolBinding, McpAppToolInfo
from local_runtime.workspace.watch import (
    ALL_CONFIG_CHANGE_KINDS,
    ConfigChangeKind,
    WorkspaceWatchLoop,
)

if TYPE_CHECKING:
    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.mcp.lifecycle import McpConnectionCallback

logger = structlog.get_logger(__name__)

_CONTEXT_FILE_NAMES = ("AGENTS.md", ".cairnly/Agents.md", "CLAUDE.md")
_MANAGED_TOOL_NAMES = ("git", "node", "python", "uv")
_MAX_TOOLCHAIN_INVENTORY_BYTES = 64 * 1024


def _read_head(path: Path, max_lines: int | None = None) -> str | None:
    try:
        text = path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not text:
        return None
    if max_lines is None:
        return text
    lines = text.splitlines()
    if len(lines) <= max_lines:
        return "\n".join(lines)
    trimmed = "\n".join(lines[:max_lines])
    return f"{trimmed}\n... [{len(lines) - max_lines} more lines truncated]"


def _managed_toolchain_inventory() -> list[tuple[str, str, str]]:
    """Read the bounded runtime-owned managed-command inventory."""

    path = runtime_install_root() / "toolchain" / "inventory.json"
    try:
        if path.stat().st_size > _MAX_TOOLCHAIN_INVENTORY_BYTES:
            return []
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return []
    if not isinstance(payload, dict) or payload.get("schemaVersion") != 1:
        return []
    binaries = payload.get("binaries")
    if not isinstance(binaries, dict):
        return []

    inventory: list[tuple[str, str, str]] = []
    for name in _MANAGED_TOOL_NAMES:
        entry = binaries.get(name)
        if not isinstance(entry, dict):
            continue
        version = entry.get("version")
        installed_at = entry.get("installedAt")
        if not isinstance(version, str) or not isinstance(installed_at, str):
            continue
        version = version.strip()
        installed_at = installed_at.strip()
        if (
            not version
            or len(version) > 128
            or len(installed_at) > 64
            or any(ord(char) < 32 for char in version + installed_at)
        ):
            continue
        inventory.append((name, version, installed_at))
    return inventory


def workspace_environment_block(
    workspace_root: Path, client_context: ClientContext, *, machine_memory: bool = False,
) -> str:
    """Compose §2 of the system prompt: where the agent runs.

    No date or time: it would change the system prompt every day, and a
    changed prompt can't reuse the cached prefix. The date reaches the
    model as a notice in the conversation instead (``turn_notes``).
    No git branch or commit either, for the same reason (it changes with
    every commit): the agent runs git when it needs to know.

    The host is this runtime's own (``host_profile``), never the client's
    reported platform and ``$SHELL``: those describe the desktop, which is
    wrong for a remote workspace, and commands don't run in that shell.
    ``machine_memory`` points the agent at the global ``Machine`` entry for
    everything else about the machine.
    """
    client = client_context.host_client
    if client_context.client_name:
        client = f"{client_context.client_name} ({client})"
    lines: list[str] = [
        "## Environment",
        "",
        f"- Workspace root, where commands run: {workspace_root}",
        f"- Client: {client}",
        f"- Runtime host (where tools and commands run): {host_os()}",
        f"- Commands run in: {command_shell()}",
    ]
    if machine_memory:
        # Where to look; when to look is the memory guidance's rule.
        lines.append(
            "- Other machine facts (installed tools, runtimes, stable paths, known "
            'gotchas): the global memory entry "Machine".'
        )
    managed_tools = _managed_toolchain_inventory()
    if managed_tools:
        lines.append(
            "- Managed commands already installed on this runtime host "
            "(use without rediscovery):"
        )
        lines.extend(
            f"  - {name}: version {json.dumps(version)}, installed {json.dumps(installed_at)}"
            for name, version, installed_at in managed_tools
        )
        lines.append(
            "- If one of these commands actually fails, verify only that "
            "command and treat this inventory entry as stale."
        )
    return "\n".join(lines)


class Workspace:
    """Long-lived shared resources for one ``workspace_id``.

    Constructed by :class:`WorkspaceRegistry`. Holds the user-MCP pool, skills
    toolset, cached context-file content, and the watch
    loop that triggers refresh on file changes. Per-chat agents attach to this
    object via :meth:`attach_chat_agent` so refresh can fan invalidations out.
    """

    _BUILTIN_TOOL_NAMES: frozenset[str] = frozenset({"ask_user_question"})

    def __init__(
        self,
        *,
        workspace_id: str,
        workspace_root: Path,
        gateway_url: str | None,
        auth: AuthFacade,
        llm_registry: LlmRegistry,
        mcp_config_path: Path | None = None,
        user_data_dir: Path | None = None,
        mcp_error_callback: (
            Callable[[str, str, str], Awaitable[None]] | None
        ) = None,
        watch_callback: Callable[[str], Awaitable[None]] | None = None,
        mcp_connection_callback: (
            McpConnectionCallback | None
        ) = None,
        global_mcp: Any | None = None,  # GlobalMcpService (facade wiring lands
        # with the config-split cutover; stored inert until then)
    ) -> None:
        self.workspace_id = workspace_id
        self._global_mcp = global_mcp
        self.workspace_root = workspace_root.resolve()
        self.gateway_url = gateway_url
        self._auth = auth
        self._llm_registry = llm_registry
        self.mcp_config_path = (
            self.workspace_root / mcp_config_path
            if mcp_config_path is not None
            else self.workspace_root / ".cairnly" / "mcp.json"
        )
        self.user_data_dir = user_data_dir
        self._mcp_error_callback = mcp_error_callback
        self._watch_callback = watch_callback

        self._pool = McpConnections(on_state_change=self._on_pool_state_change)
        # Stable per server object: agents compare their toolsets by identity.
        self._server_views = ServerToolNameViews()
        self._mcp_lifecycle = MCPLifecycleManager(
            pool=self._pool,
            scope_id=workspace_id,
            mcp_error_callback=mcp_error_callback,
            connection_callback=mcp_connection_callback,
        )

        # Skills are discovered in ``initialize``, off the event loop.
        self.capabilities = CapabilityRegistry(
            workspace_root=self.workspace_root,
            user_data_dir=user_data_dir,
        )

        self._tools_by_name: dict[str, LocalToolBinding] = {}
        self._tool_ui_index: dict[str, McpAppToolInfo] = {}
        self._tool_list_cache: list[dict[str, Any]] = []
        self._builtin_toolsets: list[Any] = []
        self._server_instances: dict[str, Any] = {}
        # Raw per-alias config dicts from the workspace mcp.json — kept for change
        # detection: MCPToolset equality needs the same client object, so two
        # parses of an unchanged entry never compare equal.
        self._raw_server_configs: dict[str, Any] = {}
        self.parsed: ParsedMCPConfig = ParsedMCPConfig()
        self._warnings: list[str] = []
        # Per-alias "was skipped" warnings for servers that failed to connect;
        # the pool retries them, and a revival clears its warning.
        self._connect_warnings: dict[str, str] = {}

        self._context_files: dict[str, str] = {}
        self._refresh_lock = asyncio.Lock()
        self._chat_agents: weakref.WeakValueDictionary[str, Any] = (
            weakref.WeakValueDictionary()
        )
        # Aliases whose reconnect committed but whose tool rediscovery hasn't
        # completed yet (a heal can be cancelled between the two); retained so
        # the next heal repairs the tool cache instead of losing the revival.
        self._pending_rediscovery: set[str] = set()

        self._watch_loop = WorkspaceWatchLoop(
            workspace_root=self.workspace_root,
            mcp_config_path=self.mcp_config_path,
            user_data_dir=user_data_dir,
            on_change=self._on_watch_change,
        )

        # Periodic MCP liveness sweep: transports die silently while idle (SSE
        # read timeouts, stdio child exits, laptop sleep) and the pool would
        # otherwise keep handing out closed sessions.
        self._mcp_health = PeriodicTask(
            name=f"mcp-health-{workspace_id}",
            interval_seconds=MCP_HEALTH_INTERVAL_SECONDS,
            tick=self.heal_mcp,
        )

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def initialize(self) -> None:
        """Connect user MCP servers, build builtin toolsets, cache context files."""
        # Before any config is read: the watcher reconciles only what changes
        # after this, instead of reloading everything once it is ready.
        await self._watch_loop.mark_loaded()
        # Discovery reads and parses every skill folder; a worker thread keeps
        # it from stalling every other chat (skills/discovery_cache.py).
        await asyncio.to_thread(self.capabilities.initialize)
        self._tools_by_name.clear()
        self._tool_ui_index.clear()
        self._warnings.clear()
        self._connect_warnings.clear()
        self._server_instances.clear()
        self._migrate_legacy_memory()
        self._reload_context_files()

        self._builtin_toolsets = [build_ask_user_toolset()]

        self._load_user_servers()
        self._connect_warnings = await self._mcp_lifecycle.connect_all(
            self._server_instances, self._required_aliases()
        )

        tools_by_name, ui_by_tool_name, discover_warnings = (
            await self._mcp_lifecycle.discover_all_tools()
        )
        self._tools_by_name = tools_by_name
        self._tool_ui_index = ui_by_tool_name
        self._warnings.extend(discover_warnings)
        self._rebuild_tool_cache()

        self._watch_loop.start()
        self._mcp_health.start()

    async def close(self) -> None:
        """Shut down the health sweep, watch loop, and MCP pool."""
        await self._mcp_health.stop()
        await self._watch_loop.stop()
        await self._pool.close()
        self._tools_by_name.clear()
        self._tool_ui_index.clear()
        self._tool_list_cache.clear()
        self._server_instances.clear()
        self._raw_server_configs.clear()
        self._connect_warnings.clear()
        self._context_files.clear()

    # ------------------------------------------------------------------
    # Public accessors
    # ------------------------------------------------------------------

    async def build_model(self, model_name: str) -> Any:
        return await self._llm_registry.build_model(model_name)

    async def get_context_window(self, llm_id: str) -> int:
        """Return the context window (max input tokens) for *llm_id*.

        The runtime LLM registry owns model metadata fetching and caching.
        """
        return await self._llm_registry.get_context_window(llm_id)

    def get_builtin_toolsets(self) -> list[Any]:
        return list(self._builtin_toolsets)

    def get_tools(
        self, disabled_aliases: frozenset[str] | set[str] = frozenset()
    ) -> list[dict[str, Any]]:
        """Workspace tools plus non-shadowed global-pool tools.

        Workspace wins alias shadowing (same server name configured in both
        scopes). Tools of different servers never collide: the agent sees each
        under its server's namespace (``mcp/tool_names.py``), so two servers'
        same-named tools are both listed. ``disabled_aliases`` is a per-chat set
        of server aliases to omit (builtin rows always kept) — the listing then
        matches the agent build's :meth:`mcp_toolsets`."""
        tools = [
            row
            for row in self._tool_list_cache
            if row["alias"] == "builtin" or row["alias"] not in disabled_aliases
        ]
        if self._global_mcp is not None:
            exclude = self.shadowed_global_aliases() | set(disabled_aliases)
            tools.extend(self._global_mcp.tool_entries(exclude=exclude))
        return tools

    def get_tool_ui_info(self, tool_name: str) -> McpAppToolInfo | None:
        """The MCP App UI for a tool, by the name the agent called it."""
        if tool_name in self._tools_by_name or self._global_mcp is None:
            return self._tool_ui_index.get(tool_name)
        info = self._tool_ui_index.get(tool_name)
        if info is not None:
            return info
        global_info = self._global_mcp.get_tool_ui_info(tool_name)
        if (
            global_info is not None
            and global_info.server_alias in self.shadowed_global_aliases()
        ):
            return None
        return global_info

    def mcp_toolsets(
        self, disabled_aliases: frozenset[str] | set[str] = frozenset()
    ) -> list[Any]:
        """Live MCP servers for agent toolsets: this workspace's pool plus
        the global pool minus aliases this workspace's config shadows.

        Each server's tools are named ``mcp__<server>__<tool>``
        (``ServerToolNames``), so servers sharing a tool name can be in one
        agent. The views are kept per server object (``ServerToolNameViews``):
        agents compare these toolsets by identity to decide whether to rebuild. ``disabled_aliases`` is the per-chat disabled set
        (config-pool aliases; runtime-default ids in the same set are simply not pool
        aliases and no-op here). The shared pools stay connected — the servers
        are only filtered out of THIS chat's toolset."""
        toolsets: list[Any] = self._server_views.for_pool(self._pool, exclude=disabled_aliases)
        if self._global_mcp is not None:
            exclude = self.shadowed_global_aliases() | set(disabled_aliases)
            toolsets.extend(self._global_mcp.get_toolsets(exclude=exclude))
        return toolsets

    def shadowed_global_aliases(self) -> set[str]:
        """Global aliases this workspace's CONFIG overrides (configured, not
        live: a flapping workspace server must not nondeterministically swap
        in a same-named global server with different credentials). Public:
        the MCP Apps proxy applies the same policy when resolving servers."""
        if self._global_mcp is None:
            return set()
        return set(self._raw_server_configs) & self._global_mcp.configured_aliases()

    @property
    def warnings(self) -> list[str]:
        merged = [*self._warnings, *self._connect_warnings.values()]
        if self._global_mcp is not None:
            merged.extend(self._global_mcp.warnings)
        return list(dict.fromkeys(merged))

    def tool_count(
        self, disabled_aliases: frozenset[str] | set[str] = frozenset()
    ) -> int:
        """MCP tool count for the workspace + non-shadowed global tools, minus
        any per-chat ``disabled_aliases`` (kept consistent with get_tools)."""
        count = sum(
            1
            for binding in self._tools_by_name.values()
            if binding.alias not in disabled_aliases
        )
        if self._global_mcp is not None:
            exclude = self.shadowed_global_aliases() | set(disabled_aliases)
            count += sum(
                1
                for binding in self._global_mcp.tool_bindings().values()
                if binding.alias not in exclude
            )
        return count

    @property
    def pool(self) -> McpConnections:
        return self._pool

    @property
    def llm_registry(self) -> LlmRegistry:
        return self._llm_registry

    def connected_aliases(self) -> set[str]:
        return self._pool.connected_aliases()

    def attach_chat_agent(self, chat_id: str, agent: Any) -> None:
        """Hold a weak ref so refresh() can invalidate per-chat agents."""
        self._chat_agents[chat_id] = agent

    def detach_chat_agent(self, chat_id: str) -> None:
        self._chat_agents.pop(chat_id, None)

    @property
    def has_attached_chat_agents(self) -> bool:
        return bool(self._chat_agents)

    def context_file_section(self) -> str | None:
        """Compose §3 from cached root and Cairnly workspace instructions."""
        sections: list[str] = []
        for name in _CONTEXT_FILE_NAMES:
            content = self._context_files.get(name)
            if content:
                sections.append(f"### {name}\n\n{content}")
        if not sections:
            return None
        return "## User workspace instructions\n\n" + "\n\n".join(sections)

    def memory_root(self) -> Path:
        return self._memory_root()

    def environment_block(
        self,
        client_context: ClientContext,
        *,
        machine_memory: bool = False,
    ) -> str:
        """Reuse the shared Runtime host and workspace projection."""
        return workspace_environment_block(self.workspace_root, client_context, machine_memory=machine_memory)

    # ------------------------------------------------------------------
    # Refresh
    # ------------------------------------------------------------------

    async def refresh(
        self, kinds: frozenset[ConfigChangeKind] | None = None
    ) -> bool:
        """Reload the changed config categories; invalidate attached chat
        agents only when something they actually consume changed.

        ``kinds`` is the watch loop's classification of the change batch;
        ``None`` means "assume everything changed" (manual/API callers). Doing
        only the relevant work matters twice over: a skills-only edit no longer
        touches live MCP sessions, and an mcp.json edit whose raw-config diff is
        empty for THIS workspace (common with the shared global config) no
        longer invalidates attached chats — an invalidation wave during a long
        ``WAITING_FOR_APPROVAL`` park forces a rebuild on resume.

        Returns True if anything agent-visible changed (used for telemetry).
        """
        # Manual/API callers (kinds=None) keep the old contract: do all the
        # work and always invalidate — they refresh precisely because they
        # believe something changed out-of-band. Watch-attributed calls gate on
        # what actually changed.
        attributed = kinds is not None
        if kinds is None:
            kinds = ALL_CONFIG_CHANGE_KINDS
        async with self._refresh_lock:
            context_changed = False
            if ConfigChangeKind.context in kinds:
                context_changed = self._reload_context_files()
            # Skills are rebuilt off the loop but only published below, right
            # before agents are invalidated: a refresh cancelled before then
            # leaves the old toolset and its agents consistent.
            prepared_skills = None
            if ConfigChangeKind.skills in kinds:
                prepared_skills = await asyncio.to_thread(self.capabilities.prepare, refresh=True)

            mcp_changed = False
            if ConfigChangeKind.mcp in kinds:
                mcp_changed = await self._refresh_mcp_servers()

            # Skills, permission rules and subagent definitions are baked into
            # an agent's capability stack with nothing in memory to compare, so
            # a change there rebuilds every attached agent. MCP servers and the
            # AGENTS.md section need no invalidation: every agent re-checks them
            # at the start of its next turn (ChatAgent._check_inputs) and
            # rebuilds only if its own copy differs.
            concrete_change = mcp_changed or context_changed
            capability_change = (
                ConfigChangeKind.skills in kinds
                or ConfigChangeKind.permissions in kinds
                or ConfigChangeKind.subagents in kinds
            )
            # No await from here on: the new skills and the agent invalidation
            # land together.
            if prepared_skills is not None:
                self.capabilities.publish(prepared_skills)
            if not attributed or capability_change:
                for agent in list(self._chat_agents.values()):
                    try:
                        agent.invalidate()
                    except Exception:
                        logger.warning("ChatAgent.invalidate failed", exc_info=True)

            # Telemetry contract: True = a concrete, detected change (the old
            # bool(removed|added) spirit). An unattributed full refresh must
            # not report "changed" just because it assumed every category.
            return concrete_change if not attributed else (concrete_change or capability_change)

    async def _refresh_mcp_servers(self) -> bool:
        """Reload the merged MCP config; reconnect removed/added/CHANGED servers.

        A same-alias config change (command/env/url edit) previously kept the
        old session bound to the old config — treat it as remove + add.
        Returns True when the server set or any server's config changed.
        """
        old_raw = dict(self._raw_server_configs)
        new_instances: dict[str, Any] = {}
        new_raw: dict[str, Any] = {}

        self._warnings = []
        self.parsed = ParsedMCPConfig()
        try:
            server_set, warnings = load_mcp_sources(
                workspace_mcp_paths(self.workspace_root, self.mcp_config_path)
            )
            self._warnings.extend(warnings)
            self.parsed = server_set.parsed
            new_instances = server_set.instances
            new_raw = server_set.raw_by_alias
        except Exception as exc:
            self._warnings.append(f"Failed to reload MCP config: {exc}")

        removed, changed = diff_raw_servers(old_raw, new_raw)
        # Disconnect removed AND changed aliases; the ``added`` computation
        # below naturally picks the changed ones back up for a fresh connect.
        await self._mcp_lifecycle.disconnect_servers(removed | changed)

        added = set(new_instances) - self._pool.connected_aliases()
        connect_warnings = await self._mcp_lifecycle.connect_new_servers(
            new_instances, added
        )
        live = self._pool.connected_aliases()
        self._connect_warnings = {
            alias: warning
            for alias, warning in {**self._connect_warnings, **connect_warnings}.items()
            if alias in new_instances and alias not in live
        }

        self._server_instances = new_instances
        self._raw_server_configs = new_raw

        tools_by_name, ui_by_tool_name, discover_warnings = (
            await self._mcp_lifecycle.discover_all_tools()
        )
        self._tools_by_name = tools_by_name
        self._tool_ui_index = ui_by_tool_name
        self._warnings.extend(discover_warnings)
        self._rebuild_tool_cache()
        # This wholesale rediscovery also covers any revival a cancelled heal
        # left un-rediscovered.
        self._pending_rediscovery = set()

        return bool(removed or added or changed)

    async def heal_mcp(self, *, force: bool = False) -> dict[str, bool]:
        """Ping MCP sessions, reconnect dead ones — including servers whose
        first connect failed — and rediscover tools for any that came back.

        The periodic sweep calls this on its cadence (backoff respected); the
        pre-resume path calls it with ``force=True`` so an approval answered
        hours later heals the pool before the run continues.

        Serialised with :meth:`refresh` via ``_refresh_lock``: both mutate
        pool connections and the tool cache, and an unserialised heal could
        resurrect a server a concurrent refresh just removed.
        """
        if not force and self._has_streaming_chat_agents():
            # Don't ping-probe servers while a turn is actively running: a
            # busy stdio server can miss the ping deadline mid-tool-call and
            # a teardown would kill that call. The next quiet sweep catches
            # a server that died meanwhile, and the pre-resume heal
            # (force=True) covers the parked-approval path.
            return {}
        async with self._refresh_lock:
            dead_before = self._pool.dead_aliases()
            results = await self._pool.check_health(
                force=force,
                timeout=MCP_FORCE_PING_TIMEOUT_SECONDS if force else 3.0,
            )
            revived = {alias for alias in dead_before if results.get(alias)}
            for alias in revived:
                self._connect_warnings.pop(alias, None)
            # Union with revivals whose rediscovery a previous heal didn't
            # finish (cancelled/failed between reconnect-commit and discover):
            # by the next sweep those aliases are already "connected", so a
            # per-call diff alone would never repair the tool cache.
            self._pending_rediscovery |= revived
            if self._pending_rediscovery:
                logger.info(
                    "MCP connections restored; rediscovering tools",
                    workspace_id=self.workspace_id,
                    aliases=sorted(self._pending_rediscovery),
                )
                tools_by_name, ui_by_tool_name, warnings = (
                    await self._mcp_lifecycle.discover_all_tools()
                )
                self._tools_by_name = tools_by_name
                self._tool_ui_index = ui_by_tool_name
                self._warnings.extend(warnings)
                self._rebuild_tool_cache()
                self._pending_rediscovery = set()
        if force and self._global_mcp is not None:
            # Outside our _refresh_lock (no lock coupling): the pre-resume
            # heal must also revive GLOBAL servers, or the resumed run's
            # toolset union comes up short. Periodic (unforced) sweeps skip
            # this — the global service runs its own.
            try:
                await self._global_mcp.heal(force=True)
            except Exception:
                logger.warning(
                    "Global MCP heal failed", workspace_id=self.workspace_id,
                    exc_info=True,
                )
        return results

    def _has_streaming_chat_agents(self) -> bool:
        return any(
            getattr(agent, "state", None) == ChatLifecycleState.STREAMING
            for agent in list(self._chat_agents.values())
        )

    async def _on_pool_state_change(
        self, alias: str, state: str, error: str | None
    ) -> None:
        """Map pool liveness transitions onto the existing McpConnection
        signal vocabulary so trackers/UI see reconnects like any connect."""
        signal = {
            "lost": "disconnect_requested",
            "reconnecting": "connect_requested",
            "reconnected": "handshake_ok",
            "reconnect_failed": "handshake_error",
        }.get(state)
        if signal is None:
            return
        # Connection signals carry "" for no error (McpServerFailed.error is a str).
        await self._mcp_lifecycle.notify_connection(alias, signal, error=error or "")

    async def _on_watch_change(self, kinds: frozenset[ConfigChangeKind]) -> None:
        changed = await self.refresh(kinds)
        # Only fan out when something agent-visible changed: the callback path
        # (workspace_config_changed saga) invalidates every live chat agent for
        # this workspace and broadcasts to clients — firing it for a no-op edit
        # would defeat refresh()'s gating and force parked approvals through a
        # pointless rebuild on resume.
        if changed and self._watch_callback is not None:
            try:
                await self._watch_callback(self.workspace_id)
            except Exception:
                logger.warning("watch callback failed", exc_info=True)

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _required_aliases(self) -> set[str]:
        return set(self.parsed.required_aliases)

    def _load_user_servers(self) -> None:
        try:
            server_set, warnings = load_mcp_sources(
                workspace_mcp_paths(self.workspace_root, self.mcp_config_path)
            )
            self._warnings.extend(warnings)
        except Exception as exc:
            self._warnings.append(f"Failed to parse MCP config: {exc}")
            return
        self.parsed = server_set.parsed
        self._server_instances.update(server_set.instances)
        self._raw_server_configs.update(server_set.raw_by_alias)

    def _rebuild_tool_cache(self) -> None:
        user_tools = [
            {"alias": b.alias, "name": b.name, "description": b.description}
            for b in self._tools_by_name.values()
        ]
        builtin_tools = [
            {"alias": "builtin", "name": name, "description": None}
            for name in sorted(self._BUILTIN_TOOL_NAMES)
        ]
        self._tool_list_cache = [*builtin_tools, *user_tools]

    def _reload_context_files(self) -> bool:
        """Reload context-file heads; return True if their content changed."""
        previous = dict(self._context_files)
        self._context_files.clear()
        for name in _CONTEXT_FILE_NAMES:
            content = _read_head(self.workspace_root / name)
            if content is not None:
                self._context_files[name] = content
        return self._context_files != previous

    def _memory_root(self) -> Path:
        if self.user_data_dir is None:
            return self.workspace_root / ".cairnly" / "memory"
        return workspace_memory_dir(self.user_data_dir, self.workspace_id)

    def _migrate_legacy_memory(self) -> None:
        """One-shot copy of legacy ``<workspace>/.cairnly/MEMORY.md`` into our
        app data dir if the new index doesn't yet exist."""
        if self.user_data_dir is None:
            return
        migrate_legacy_memory(
            workspace_root=self.workspace_root,
            memory_root=self._memory_root(),
            workspace_id=self.workspace_id,
        )
