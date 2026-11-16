"""Scope-agnostic MCP server lifecycle: connect, discover, fan out signals.

Shared by the per-workspace pool (``Workspace``) and the process-wide global
pool (``GlobalMcpService``). ``scope_id`` is the first argument of both
callbacks — a workspace id for workspace pools, ``"global"`` for the global
pool — and keys the McpConnection state machines in the tracker.

Also home to the config-file helpers both owners share: reading an
``mcp.json``, parsing it into server instances, and diffing raw server
configs across a refresh.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import structlog
from local_runtime.mcp.config import ParsedMCPConfig, load_mcp_config_from_dict, mcp_server_entries
from local_runtime.mcp.connections import McpConnections
from local_runtime.mcp.tool_names import agent_tool_name
from local_runtime.workspace.models import LocalToolBinding, McpAppToolInfo

logger = structlog.get_logger(__name__)

MCP_HEALTH_INTERVAL_SECONDS = 60.0
# Pre-resume heals ping with a longer deadline: a false-positive teardown at
# resume time would kill other chats' in-flight calls on that server.
MCP_FORCE_PING_TIMEOUT_SECONDS = 10.0
# Per-server deadline for the workspace's cold connect. Generous enough for a
# slow stdio server that still works (npx cold start), bounded so one hung
# server can't stall the first turn forever.
MCP_CONNECT_TIMEOUT_SECONDS = 20.0
# Per-server deadline for tool discovery — same reasoning as the connect budget.
MCP_DISCOVER_TIMEOUT_SECONDS = 20.0



#: Reports an MCP connection signal: (scope id, server alias, signal, error);
#: the error is "" when there is none.
type McpConnectionCallback = Callable[[str, str, str, str], Awaitable[None]]

class RegistryEntriesNotSupportedError(RuntimeError):
    """The local runtime does not support ``registry://`` MCP entries."""


@dataclass(slots=True)
class ParsedServerSet:
    """Parsed ``mcpServers`` ready for pool connection.

    ``raw_by_alias`` keeps effective config dicts after environment expansion for
    change detection — parsed toolsets don't compare by configuration, so e.g.
    a rotated Authorization header would otherwise go unnoticed.
    """

    warnings: list[str] = field(default_factory=list)
    configured_aliases: set[str] = field(default_factory=set)
    instances: dict[str, Any] = field(default_factory=dict)
    raw_by_alias: dict[str, Any] = field(default_factory=dict)
    parsed: ParsedMCPConfig = field(default_factory=ParsedMCPConfig)


def read_mcp_json_file(
    path: Path, label: str
) -> tuple[dict[str, Any] | None, str | None]:
    """Read one mcp.json; returns ``(raw, warning)`` — never raises."""
    if not path.exists():
        return None, None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        return None, f"Failed to read {label} MCP config: {exc}"
    if not isinstance(raw, dict):
        return None, f"Failed to read {label} MCP config: expected JSON object"
    return raw, None


def _merge_server_sets(target: ParsedServerSet, source: ParsedServerSet) -> None:
    # Even an invalid higher-precedence definition shadows the lower one.
    for alias in source.configured_aliases:
        target.instances.pop(alias, None)
        target.raw_by_alias.pop(alias, None)
        target.parsed.effective_server_entries.pop(alias, None)
        target.parsed.servers.pop(alias, None)
    target.configured_aliases.update(source.configured_aliases)
    target.instances.update(source.instances)
    target.raw_by_alias.update(source.raw_by_alias)
    target.warnings.extend(source.warnings)
    target.parsed.required_aliases.difference_update(source.configured_aliases)
    target.parsed.required_aliases.update(source.parsed.required_aliases)
    target.parsed.effective_server_entries.update(source.parsed.effective_server_entries)
    target.parsed.servers.update(source.parsed.servers)


def parse_mcp_servers(raw_data: dict[str, Any], *, source: str) -> ParsedServerSet:
    """Parse servers independently so one bad entry cannot hide healthy tools."""
    result = ParsedServerSet(parsed=load_mcp_config_from_dict({
        "watchInterval": raw_data.get("watchInterval")
    }))
    for alias, entry in mcp_server_entries(raw_data).items():
        result.configured_aliases.add(alias)
        try:
            parsed = load_mcp_config_from_dict({"mcpServers": {alias: entry}})
            if parsed.registry_services:
                raise RegistryEntriesNotSupportedError(
                    "Local runtime does not support registry-backed MCP entries"
                )
            item = ParsedServerSet(parsed=parsed, configured_aliases={alias})
            for name, server in parsed.servers.items():
                item.instances[name] = server
                item.raw_by_alias[name] = parsed.effective_server_entries[name]
            _merge_server_sets(result, item)
        except Exception as exc:
            result.warnings.append(f"MCP server '{alias}' in '{source}' was skipped: {exc}")
    return result


def load_mcp_sources(paths: tuple[Path, ...]) -> tuple[ParsedServerSet, list[str]]:
    """Merge independently parsed files, replacing whole entries by precedence."""
    merged = ParsedServerSet()
    warnings: list[str] = []
    for path in paths:
        raw, warning = read_mcp_json_file(path, "workspace")
        if warning:
            warnings.append(f"{warning} ({path})")
        if raw is None:
            continue
        try:
            source = parse_mcp_servers(raw, source=str(path))
        except Exception as exc:
            warnings.append(f"Failed to parse MCP config '{path}': {exc}")
            continue
        _merge_server_sets(merged, source)
        warnings.extend(source.warnings)
        if "watchInterval" in raw:
            merged.parsed.watch_interval = source.parsed.watch_interval
    return merged, warnings


def diff_raw_servers(
    old_raw: dict[str, Any], new_raw: dict[str, Any]
) -> tuple[set[str], set[str]]:
    """Return ``(removed, changed)`` alias sets between two raw config maps.

    Compares RAW config dicts, not parsed instances (see ParsedServerSet).
    A changed alias must be disconnected and reconnected fresh.
    """
    old_aliases = set(old_raw)
    new_aliases = set(new_raw)
    removed = old_aliases - new_aliases
    changed = {
        alias
        for alias in old_aliases & new_aliases
        if old_raw[alias] != new_raw[alias]
    }
    return removed, changed


def _extract_tool_ui_resource_uri(tool: Any) -> str | None:
    meta = getattr(tool, "meta", None) or getattr(tool, "_meta", None)
    if not isinstance(meta, dict) and hasattr(tool, "model_dump"):
        try:
            dumped = tool.model_dump()
        except Exception:
            dumped = None
        if isinstance(dumped, dict):
            raw_meta = dumped.get("_meta") or dumped.get("meta")
            if isinstance(raw_meta, dict):
                meta = raw_meta

    if not isinstance(meta, dict):
        return None

    ui = meta.get("ui")
    if isinstance(ui, dict):
        uri = ui.get("resourceUri")
        if isinstance(uri, str) and uri.startswith("ui://"):
            return uri

    legacy = meta.get("ui/resourceUri")
    if isinstance(legacy, str) and legacy.startswith("ui://"):
        return legacy

    return None


class MCPLifecycleManager:
    """Connects MCP servers for one scope, discovers tools, fans out errors."""

    def __init__(
        self,
        *,
        pool: McpConnections,
        scope_id: str,
        mcp_error_callback: (
            Callable[[str, str, str], Awaitable[None]] | None
        ) = None,
        connection_callback: (
            McpConnectionCallback | None
        ) = None,
    ) -> None:
        self._pool = pool
        self._scope_id = scope_id
        self._mcp_error_callback = mcp_error_callback
        # Optional sink for connection signals (scope_id, alias, signal,
        # error). Drives the McpConnection state machine via the composition
        # root; this manager stays free of bus/state-machine knowledge.
        self._connection_callback = connection_callback

    async def connect_all(
        self,
        server_instances: dict[str, Any],
        required_aliases: set[str],
    ) -> dict[str, str]:
        """Connect every server CONCURRENTLY, each with its own deadline.

        Cold start blocks the first turn on this, so N servers must cost
        max(connect) rather than sum(connect) — three stdio servers at ~2s each
        were serializing into ~6s of dead air before the model was even called.
        The per-attempt timeout also bounds a hung server, which previously
        stalled the first turn indefinitely.

        Outcomes are applied in config order for deterministic warnings.
        Required entries are reported as such but do not block healthy servers.
        Returns ``{alias: warning}`` for the servers that failed; the pool keeps
        them and retries them on its health sweep.
        """

        async def _connect_one(alias: str, server: Any) -> Exception | None:
            await self._notify_connection(alias, "connect_requested")
            try:
                await asyncio.wait_for(
                    self._pool.connect(alias, server), MCP_CONNECT_TIMEOUT_SECONDS
                )
            except TimeoutError:
                return TimeoutError(
                    f"timed out after {MCP_CONNECT_TIMEOUT_SECONDS:.0f}s"
                )
            except Exception as exc:
                return exc
            return None

        aliases = list(server_instances)
        outcomes = await asyncio.gather(
            *(_connect_one(alias, server_instances[alias]) for alias in aliases)
        )

        warnings: dict[str, str] = {}
        for alias, exc in zip(aliases, outcomes, strict=True):
            if exc is None:
                await self._notify_connection(alias, "handshake_ok")
                continue
            await self._notify_connection(alias, "handshake_error", error=str(exc))
            await self._notify_error(alias, str(exc))
            label = "Required" if alias in required_aliases else "Optional"
            warnings[alias] = f"{label} MCP server '{alias}' was skipped: {exc}"
            logger.warning("MCP server skipped", alias=alias, error=str(exc))

        return warnings

    async def discover_all_tools(
        self,
    ) -> tuple[dict[str, LocalToolBinding], dict[str, McpAppToolInfo], list[str]]:
        """Every connected server's tools, keyed by the name the agent sees
        (``mcp__<server>__<tool>``, see ``mcp/tool_names.py``). Bindings keep
        the server's own tool name for display."""
        tools_by_name: dict[str, LocalToolBinding] = {}
        ui_by_tool_name: dict[str, McpAppToolInfo] = {}
        warnings: list[str] = []

        # Fetch every server's tools concurrently (same cold-start reasoning as
        # connect_all), then merge in alias order so the result is deterministic.
        aliases = sorted(
            alias
            for alias in self._pool.connected_aliases()
            if self._pool.get(alias) is not None
        )

        async def _list_one(alias: str) -> Any:
            server = self._pool.get(alias)
            assert server is not None  # listed from the pool's own aliases
            try:
                return await asyncio.wait_for(
                    server.list_tools(), MCP_DISCOVER_TIMEOUT_SECONDS
                )
            except TimeoutError:
                return TimeoutError(
                    f"timed out after {MCP_DISCOVER_TIMEOUT_SECONDS:.0f}s"
                )
            except Exception as exc:
                return exc

        listings = await asyncio.gather(*(_list_one(alias) for alias in aliases))

        for alias, tools in zip(aliases, listings, strict=True):
            try:
                if isinstance(tools, Exception):
                    raise tools
                for tool in tools:
                    tool_name = getattr(tool, "name", None)
                    if not isinstance(tool_name, str) or not tool_name.strip():
                        continue
                    agent_name = agent_tool_name(alias, tool_name)
                    if agent_name in tools_by_name:
                        # Only one server listing a tool twice gets here;
                        # ServerToolNames keeps its first one too.
                        warnings.append(
                            f"Duplicate tool '{tool_name}' from '{alias}' was skipped."
                        )
                        continue
                    # MCP SDK v2 renames the field to ``input_schema`` (reading
                    # the old name there warns on every discovery); v1 has only
                    # ``inputSchema``.
                    parameters = getattr(tool, "input_schema", None) or getattr(
                        tool, "inputSchema", None
                    )
                    if not isinstance(parameters, dict):
                        parameters = {"type": "object", "properties": {}}
                    tools_by_name[agent_name] = LocalToolBinding(
                        alias=alias,
                        name=tool_name,
                        description=(
                            getattr(tool, "description", None)
                            if isinstance(getattr(tool, "description", None), str)
                            else None
                        ),
                        parameters=parameters,
                    )
                    ui_resource_uri = _extract_tool_ui_resource_uri(tool)
                    if ui_resource_uri:
                        ui_by_tool_name[agent_name] = McpAppToolInfo(
                            resource_uri=ui_resource_uri,
                            server_alias=alias,
                        )
            except Exception as exc:
                warnings.append(f"Tool discovery failed for '{alias}': {exc}")
                logger.warning("Tool discovery failed", alias=alias, error=str(exc))

        return tools_by_name, ui_by_tool_name, warnings

    async def disconnect_servers(self, aliases: set[str]) -> None:
        for alias in aliases:
            await self._pool.disconnect(alias)
            await self._notify_connection(alias, "disconnect_requested")

    async def connect_new_servers(
        self,
        new_instances: dict[str, Any],
        aliases_to_connect: set[str],
    ) -> dict[str, str]:
        return await self.connect_all(
            {alias: server for alias, server in new_instances.items()
             if alias in aliases_to_connect},
            set(),
        )

    async def notify_connection(
        self, server_alias: str, signal: str, *, error: str = ""
    ) -> None:
        """Public signal entry for pool owners (e.g. liveness transitions)."""
        await self._notify_connection(server_alias, signal, error=error)

    async def connect_bounded(
        self,
        instances: dict[str, Any],
        aliases: set[str],
        *,
        timeout: float,
        required_aliases: frozenset[str] | set[str] = frozenset(),
    ) -> None:
        """Connect the aliases CONCURRENTLY, each with a per-attempt deadline;
        failures degrade to log warnings (required ones only get louder
        wording — a process-level pool must never raise out of startup).
        Callers derive user-facing warnings from pool state afterwards; the
        pool retries failed servers quietly on its own backoff.
        """

        async def _connect_one(alias: str, server: Any) -> None:
            await self._notify_connection(alias, "connect_requested")
            try:
                await asyncio.wait_for(self._pool.connect(alias, server), timeout)
            except Exception as exc:
                await self._notify_connection(alias, "handshake_error", error=str(exc))
                await self._notify_error(alias, str(exc))
                logger.warning(
                    "MCP server failed to connect",
                    alias=alias,
                    scope=self._scope_id,
                    required=alias in required_aliases,
                    error=str(exc),
                )
                return
            await self._notify_connection(alias, "handshake_ok")

        # Concurrent: N down servers must cost max(timeout), not N*timeout —
        # these run under the owner's refresh lock, which the approval-resume
        # force-heal waits on.
        await asyncio.gather(
            *(
                _connect_one(alias, instances[alias])
                for alias in sorted(aliases)
                if instances.get(alias) is not None
            )
        )

    async def _notify_error(self, server_alias: str, error: str) -> None:
        if self._mcp_error_callback is None:
            return
        try:
            await self._mcp_error_callback(self._scope_id, server_alias, error)
        except Exception as exc:
            logger.warning(
                "mcp.error fan-out failed",
                alias=server_alias,
                error=str(exc),
            )

    async def _notify_connection(
        self, server_alias: str, signal: str, *, error: str = ""
    ) -> None:
        if self._connection_callback is None:
            return
        try:
            await self._connection_callback(
                self._scope_id, server_alias, signal, error
            )
        except Exception as exc:
            logger.warning(
                "mcp connection signal fan-out failed",
                alias=server_alias,
                signal=signal,
                error=str(exc),
            )
