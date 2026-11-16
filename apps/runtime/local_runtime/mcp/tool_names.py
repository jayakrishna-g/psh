"""Agent-facing names for MCP config servers' tools: ``mcp__<server>__<tool>``.

Servers from ``mcp.json`` (workspace and global) used to reach the agent under
their tools' own names, and pydantic-ai refuses two tools with one name: a
second server with a ``search`` tool failed every turn in the workspace, while
the tool listing claimed the first server simply won. Namespacing each server's
tools by its alias makes names unique across servers. The spelling is Claude
Code's, so hook matchers like ``mcp__memory__.*`` work as written, and the
desktop already splits it into server and action for display.

A name must also be one every model API accepts: ``[A-Za-z0-9_-]`` and at most
64 characters (OpenAI's limit, the strictest). An alias or tool name that is
not already like that is cleaned up and given a short hash of the original, so
two different originals never end up with the same name.

The runtime-owned servers keep their own names: MR Hub's ``tool_prefix``
(``mcp/defaults.py``) and the desktop host's tools, which the runtime itself
calls by name.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any

from pydantic_ai import RunContext
from pydantic_ai.toolsets import ToolsetTool, WrapperToolset

if TYPE_CHECKING:
    from local_runtime.mcp.connections import McpConnections

MCP_TOOL_NAME_PREFIX = "mcp__"
SERVER_SEPARATOR = "__"
MAX_TOOL_NAME_LENGTH = 64
# Keeps at least 27 characters of a 64-character name for the tool itself.
MAX_SERVER_NAMESPACE_LENGTH = 30

_HASH_LENGTH = 6
_INVALID_CHARACTERS = re.compile(r"[^A-Za-z0-9_-]+")
_UNDERSCORE_RUNS = re.compile(r"_{2,}")


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:_HASH_LENGTH]


def _shortened(value: str, original: str, limit: int) -> str:
    """``value`` cut to fit ``limit`` with a hash of ``original`` appended."""
    return f"{value[: limit - _HASH_LENGTH - 1]}-{_short_hash(original)}"


def server_namespace(alias: str) -> str:
    """The server part of a tool name: the alias itself when it is a plain name.

    Otherwise the alias with invalid characters replaced, underscore runs
    collapsed (``__`` separates the parts) and a hash of the alias appended.
    """
    cleaned = _UNDERSCORE_RUNS.sub("_", _INVALID_CHARACTERS.sub("_", alias)).strip("_")
    if cleaned == alias and len(alias) <= MAX_SERVER_NAMESPACE_LENGTH:
        return alias
    return _shortened(cleaned or "server", alias, MAX_SERVER_NAMESPACE_LENGTH)


def agent_tool_name(alias: str, tool_name: str) -> str:
    """``mcp__<server>__<tool>`` for one tool of the server configured as ``alias``."""
    prefix = f"{MCP_TOOL_NAME_PREFIX}{server_namespace(alias)}{SERVER_SEPARATOR}"
    tool = _INVALID_CHARACTERS.sub("_", tool_name) or "tool"
    budget = MAX_TOOL_NAME_LENGTH - len(prefix)
    if tool != tool_name or len(tool) > budget:
        tool = _shortened(tool, tool_name, min(budget, len(tool) + _HASH_LENGTH + 1))
    return prefix + tool


@dataclass
class ServerToolNames(WrapperToolset[Any]):
    """One config server's tools as the agent sees them, named by :func:`agent_tool_name`.

    Wraps the pool-held server per agent build; entering and leaving it enters
    and leaves the server, so the pool's connection is shared as before.
    """

    alias: str
    _original_names: dict[str, str] = field(
        default_factory=dict, init=False, repr=False, compare=False
    )

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        tools: dict[str, ToolsetTool[Any]] = {}
        original_names: dict[str, str] = {}
        for name, tool in (await super().get_tools(ctx)).items():
            new_name = agent_tool_name(self.alias, name)
            # Distinct names map to distinct agent names (the hash), so this
            # only guards a pathological server; discovery warns about it.
            if new_name in tools:
                continue
            original_names[new_name] = name
            tools[new_name] = replace(
                tool, toolset=self, tool_def=replace(tool.tool_def, name=new_name)
            )
        self._original_names = original_names
        return tools

    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[Any],
        tool: ToolsetTool[Any],
    ) -> Any:
        original_name = self._original_names.get(name, name)
        ctx = replace(ctx, tool_name=original_name)
        tool = replace(tool, tool_def=replace(tool.tool_def, name=original_name))
        return await super().call_tool(original_name, tool_args, ctx, tool)


class ServerToolNameViews:
    """One :class:`ServerToolNames` per pool-held server object.

    A chat agent decides whether it is stale by comparing the toolsets it was
    built with against the workspace's current ones by identity
    (``ChatAgent._toolsets_changed``). The pool re-enters the same server object
    when it revives one, so the view must stay the same object too, and change
    only when the pool holds a different server. Views of aliases the pool no
    longer knows are dropped, so a removed server can be collected.
    """

    def __init__(self) -> None:
        self._views: dict[str, ServerToolNames] = {}

    def for_pool(
        self, pool: McpConnections, *, exclude: Iterable[str] = ()
    ) -> list[ServerToolNames]:
        """The live servers of ``pool`` minus ``exclude``, in alias order."""
        known = pool.known_aliases()
        for alias in [alias for alias in self._views if alias not in known]:
            del self._views[alias]
        views: list[ServerToolNames] = []
        for alias in sorted(pool.connected_aliases() - set(exclude)):
            server = pool.get(alias)
            if server is None:
                continue
            view = self._views.get(alias)
            if view is None or view.wrapped is not server:
                view = self._views[alias] = ServerToolNames(server, alias)
            views.append(view)
        return views
