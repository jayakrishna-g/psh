"""MCP config parsing for the local runtime.

Vendored from `cairnly_sdk.mcp.config`. Each direct entry becomes a pydantic-ai
``MCPToolset`` on a FastMCP transport; the servers are held by
`local_runtime.mcp.connections.McpConnections`.
"""

from __future__ import annotations

import json
import os
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx2
from local_runtime import env_isolation
from local_runtime.mcp.http_client import runtime_mcp_http_client_factory
from local_runtime.mcp.schema import HttpServerEntry, StdioServerEntry
from local_runtime.mcp.toolset import runtime_mcp_toolset

if TYPE_CHECKING:
    from pydantic_ai.mcp import MCPToolset
from pydantic import ValidationError

MCP_REGISTRY_URL_PREFIX = "registry://"
MCP_REQUIRED_KEY = "required"

DEFAULT_MCP_WATCH_INTERVAL: float = 30.0

# Every config server has run with pydantic-ai's defaults — 5s to initialize,
# 5 minutes between messages, one tool retry: the config's own timeout and
# retry keys were never read. Kept, so the move to MCPToolset changes nothing.
MCP_INIT_TIMEOUT_SECONDS = 5.0
MCP_READ_TIMEOUT_SECONDS = 5 * 60.0
MCP_TOOL_MAX_RETRIES = 1


@dataclass(slots=True)
class ParsedMCPConfig:
    """Normalized MCP runtime configuration parsed from ``mcp.json``."""

    config_path: Path | None = None
    # alias -> MCPToolset for each direct (non-registry) entry.
    servers: dict[str, Any] = field(default_factory=dict)
    registry_services: dict[str, str] = field(default_factory=dict)
    registry_server_options: dict[str, dict[str, Any]] = field(default_factory=dict)
    required_aliases: set[str] = field(default_factory=set)
    watch_interval: float = DEFAULT_MCP_WATCH_INTERVAL
    effective_server_entries: dict[str, dict[str, Any]] = field(default_factory=dict, repr=False)


def workspace_mcp_paths(root: Path, explicit: Path | None = None) -> tuple[Path, ...]:
    """All sources, lowest precedence first, including files not yet created."""
    root = root.resolve()
    paths = [root / "mcp.json", root / ".mcp.json", root / ".cairnly" / "mcp.json"]
    if explicit is not None:
        explicit = (root / explicit).resolve()
        # Client discovery passes a standard filename too. That must not change
        # the precedence as files are subsequently created or deleted.
        if explicit not in paths:
            paths.append(explicit)
    return tuple(paths)


def mcp_server_entries(raw_data: dict[str, Any]) -> dict[str, Any]:
    """Normalize both formats; mcpServers wins duplicate names within a file."""
    entries: dict[str, Any] = {}
    for key in ("servers", "mcpServers"):
        value = raw_data.get(key)
        if value is None:
            continue
        if not isinstance(value, dict):
            raise ValueError(f"'{key}' must be an object")
        entries.update(value)
    return entries


_ENV_REFERENCE = re.compile(r"\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}]*))?\}")
_ENV_FIELDS = frozenset({"command", "args", "cwd", "env", "url", "headers"})


def _expand_environment(value: Any, environ: dict[str, str]) -> Any:
    """Expand config values once, without interpreting substituted contents."""
    if isinstance(value, str):
        def substitute(match: re.Match[str]) -> str:
            name, fallback = match.groups()
            resolved = environ.get(name)
            if fallback is not None and not resolved:
                return fallback
            if resolved is None:
                raise ValueError(f"Missing environment variable '{name}' in MCP config")
            return resolved

        return _ENV_REFERENCE.sub(substitute, value)
    if isinstance(value, list):
        return [_expand_environment(item, environ) for item in value]
    if isinstance(value, dict):
        return {key: _expand_environment(item, environ) for key, item in value.items()}
    return value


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


def _user_path_command(
    command: str, env: dict[str, str] | None
) -> tuple[str, dict[str, str] | None]:
    """Resolve a stdio server against the user's PATH, not the packaged runtime's.

    PyApp prepends the runtime interpreter's directory to the daemon's PATH, so a
    bare ``python`` would otherwise start the runtime's own interpreter. The MCP
    SDK looks the command up in the daemon's PATH on Windows and in the child env
    elsewhere, so both are set. A PATH the config supplies explicitly wins.
    """
    path = env_isolation.user_path() if env_isolation.is_packaged_runtime() else None
    if path is None:
        return command, env
    env = dict(env or {})
    env.setdefault("PATH", path)
    if not os.path.isabs(command) and (resolved := shutil.which(command, path=env["PATH"])):
        command = resolved
    return command, env


def build_mcp_toolset(alias: str, entry: dict[str, Any]) -> MCPToolset:
    """One config entry as an ``MCPToolset``: HTTP when it has a ``url`` (SSE
    for a ``/sse`` path, else streamable HTTP), stdio otherwise.

    Raises ``ValidationError`` for an entry of the wrong shape.
    """
    # Imported here, not at module load: the global pool connects in the
    # background, so FastMCP's client stack need not load before the daemon is
    # ready.
    from fastmcp.client.transports import SSETransport, StdioTransport, StreamableHttpTransport

    if "url" in entry:
        http = HttpServerEntry.model_validate(entry)
        factory = runtime_mcp_http_client_factory(
            timeout=httpx2.Timeout(MCP_INIT_TIMEOUT_SECONDS, read=MCP_READ_TIMEOUT_SECONDS)
        )
        transport: Any
        if http.url.endswith("/sse"):
            transport = SSETransport(
                http.url,
                headers=http.headers,
                sse_read_timeout=MCP_READ_TIMEOUT_SECONDS,
                httpx_client_factory=factory,
            )
        else:
            transport = StreamableHttpTransport(
                http.url, headers=http.headers, httpx_client_factory=factory
            )
    else:
        stdio = StdioServerEntry.model_validate(entry)
        command, env = _user_path_command(stdio.command, stdio.env)
        # keep_alive=False: the child lives exactly as long as the held
        # connection — FastMCP's default would leave it running after release.
        transport = StdioTransport(
            command=command,
            args=list(stdio.args),
            env=env,
            cwd=stdio.cwd,
            keep_alive=False,
        )
    return runtime_mcp_toolset(
        transport,
        id=alias,
        init_timeout=MCP_INIT_TIMEOUT_SECONDS,
        read_timeout=MCP_READ_TIMEOUT_SECONDS,
        max_retries=MCP_TOOL_MAX_RETRIES,
    )


def _parse_mcp_raw_data(
    raw_data: dict[str, Any],
    parsed: ParsedMCPConfig,
    source_label: str = "<in-memory>",
) -> None:
    raw_watch_interval = raw_data.get("watchInterval")
    if raw_watch_interval is not None:
        try:
            parsed.watch_interval = float(raw_watch_interval)
        except (TypeError, ValueError) as exc:
            raise ValueError(
                f"Invalid MCP config '{source_label}': 'watchInterval' must be a number"
            ) from exc

    raw_servers = mcp_server_entries(raw_data)

    direct_entries: dict[str, dict[str, Any]] = {}
    environ = dict(os.environ)

    for alias, raw_entry in raw_servers.items():
        if not isinstance(raw_entry, dict):
            raise ValueError(
                f"Invalid MCP config '{source_label}': entry '{alias}' must be an object"
            )

        normalized = dict(raw_entry)
        if "url" not in normalized and "serverUrl" in normalized:
            normalized["url"] = normalized["serverUrl"]
        normalized.pop("serverUrl", None)
        entry = {
            key: _expand_environment(value, environ) if key in _ENV_FIELDS else value
            for key, value in normalized.items()
        }
        parsed.effective_server_entries[alias] = dict(entry)
        if entry.get("cwd") is not None and not isinstance(entry["cwd"], str):
            raise ValueError(f"Invalid MCP config '{source_label}': entry '{alias}' cwd must be a string")
        required_value = entry.pop(MCP_REQUIRED_KEY, False)
        if not isinstance(required_value, bool):
            raise ValueError(
                f"Invalid MCP config '{source_label}': entry '{alias}' has non-boolean '{MCP_REQUIRED_KEY}'"
            )
        if required_value:
            parsed.required_aliases.add(alias)

        url = entry.get("url")
        if isinstance(url, str) and url.startswith(MCP_REGISTRY_URL_PREFIX):
            service_name = url[len(MCP_REGISTRY_URL_PREFIX):].strip()
            if not service_name:
                raise ValueError(
                    f"Invalid MCP config '{source_label}': entry '{alias}' has empty registry service name"
                )
            entry.pop("url", None)
            parsed.registry_services[alias] = service_name
            parsed.registry_server_options[alias] = entry
            continue

        direct_entries[alias] = entry

    for alias, entry in direct_entries.items():
        try:
            parsed.servers[alias] = build_mcp_toolset(alias, entry)
        except Exception as exc:
            # Pydantic errors can include input values (expanded credentials).
            # Report only field locations and error types, never values or context.
            detail = type(exc).__name__
            if isinstance(exc, ValidationError):
                detail = "; ".join(
                    f"mcpServers.{alias}.{'.'.join(map(str, error['loc']))}: {error['type']}"
                    for error in exc.errors(include_input=False, include_context=False)
                )
            raise ValueError(
                f"Invalid MCP config '{source_label}': failed to parse direct MCP servers: {detail}"
            ) from None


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
    """Build a ``ParsedMCPConfig`` from an in-memory dict (e.g. a manifest)."""
    parsed = ParsedMCPConfig()
    if raw_data:
        _parse_mcp_raw_data(raw_data, parsed, source_label="<dict>")
    return parsed
