"""MCP config parsing helpers for agent runtime configuration.

This module centralizes how `mcp.json` is interpreted for agents:
- direct MCP servers (stdio/http) become pydantic-ai `MCPToolset`s (`cairnly_sdk.mcp.clients`)
- registry-backed entries are declared as `url: registry://<service_name>`
- per-entry strictness is controlled via `required: true|false`
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass(slots=True)
class DirectMCPServers:
    """Direct ``mcp.json`` servers: ``mcp_servers`` maps alias to server."""

    mcp_servers: dict[str, Any]


def _parse_direct_servers(entries: dict[str, Any]) -> DirectMCPServers:
    """Direct entries as servers, built by ``cairnly_sdk.mcp.clients``."""
    from cairnly_sdk.mcp.clients import server_from_entry

    return DirectMCPServers({alias: server_from_entry(entry) for alias, entry in entries.items()})


MCP_REGISTRY_URL_PREFIX = "registry://"
MCP_REQUIRED_KEY = "required"


DEFAULT_MCP_WATCH_INTERVAL: float = 30.0


@dataclass(slots=True)
class ParsedMCPConfig:
    """Normalized MCP runtime configuration parsed from `mcp.json`."""

    config_path: Path | None = None
    direct_server_config: DirectMCPServers | None = None
    registry_services: dict[str, str] = field(default_factory=dict)
    registry_server_options: dict[str, dict[str, Any]] = field(default_factory=dict)
    required_aliases: set[str] = field(default_factory=set)
    watch_interval: float = DEFAULT_MCP_WATCH_INTERVAL


def resolve_mcp_config_path(
    *,
    agent_dir: Path,
    mcp_config_file: str | Path | None = None,
) -> Path:
    """Resolve MCP config file path using agent-local defaults."""
    config_path = Path(mcp_config_file) if mcp_config_file else Path("mcp.json")
    if not config_path.is_absolute():
        config_path = agent_dir / config_path
    return config_path.resolve()


def _parse_mcp_raw_data(
    raw_data: dict[str, Any],
    parsed: ParsedMCPConfig,
    source_label: str = "<in-memory>",
) -> None:
    """Shared logic for populating a ``ParsedMCPConfig`` from raw dict data.

    ``load_mcp_config`` delegates to this function.
    """
    raw_watch_interval = raw_data.get("watchInterval")
    if raw_watch_interval is not None:
        try:
            parsed.watch_interval = float(raw_watch_interval)
        except (TypeError, ValueError) as exc:
            raise ValueError(
                f"Invalid MCP config '{source_label}': 'watchInterval' must be a number"
            ) from exc

    raw_servers = raw_data.get("mcpServers", {})
    if raw_servers is None:
        raw_servers = {}
    if not isinstance(raw_servers, dict):
        raise ValueError(
            f"Invalid MCP config '{source_label}': 'mcpServers' must be an object"
        )

    direct_entries: dict[str, dict[str, Any]] = {}

    for alias, raw_entry in raw_servers.items():
        if not isinstance(raw_entry, dict):
            raise ValueError(
                f"Invalid MCP config '{source_label}': entry '{alias}' must be an object"
            )

        entry = dict(raw_entry)
        required_value = entry.pop(MCP_REQUIRED_KEY, False)
        if not isinstance(required_value, bool):
            raise ValueError(
                f"Invalid MCP config '{source_label}': entry '{alias}' has non-boolean '{MCP_REQUIRED_KEY}'"
            )
        if required_value:
            parsed.required_aliases.add(alias)

        url = entry.get("url")
        if isinstance(url, str) and url.startswith(MCP_REGISTRY_URL_PREFIX):
            service_name = url[len(MCP_REGISTRY_URL_PREFIX) :].strip()
            if not service_name:
                raise ValueError(
                    f"Invalid MCP config '{source_label}': entry '{alias}' has empty registry service name"
                )
            entry.pop("url", None)
            parsed.registry_services[alias] = service_name
            parsed.registry_server_options[alias] = entry
            continue

        direct_entries[alias] = entry

    if direct_entries:
        # Imported outside the try: a broken pydantic-ai install is not a bad config.
        import pydantic_ai.mcp  # noqa: F401

        try:
            parsed.direct_server_config = _parse_direct_servers(direct_entries)
        except Exception as exc:
            raise ValueError(
                f"Invalid MCP config '{source_label}': failed to parse direct MCP servers: {exc}"
            ) from exc


def load_mcp_config(
    *,
    agent_dir: Path,
    mcp_config_file: str | Path | None = None,
) -> ParsedMCPConfig:
    """Load and normalize an agent MCP config file.

    Missing files are treated as an empty MCP configuration.
    """
    config_path = resolve_mcp_config_path(agent_dir=agent_dir, mcp_config_file=mcp_config_file)
    parsed = ParsedMCPConfig(config_path=config_path)
    if not config_path.exists():
        return parsed

    try:
        raw_data = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ValueError(f"Invalid JSON in MCP config '{config_path}': {exc}") from exc

    _parse_mcp_raw_data(raw_data, parsed, source_label=str(config_path))
    return parsed


def load_mcp_config_from_dict(raw_data: dict[str, Any]) -> ParsedMCPConfig:
    """Build a ``ParsedMCPConfig`` from an in-memory dict (e.g. from a manifest)."""
    parsed = ParsedMCPConfig()
    if raw_data:
        _parse_mcp_raw_data(raw_data, parsed, source_label="<dict>")
    return parsed


