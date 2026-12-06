"""The one place the runtime builds an ``MCPToolset``."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pydantic_ai.mcp import MCPToolset

# MCP SDK 2 (under FastMCP 4) opens a connection with a ``server/discover``
# probe and falls back to the initialize handshake for older servers. Servers
# on MCP SDK 1.x, most of them today, answer the probe with a validation-error
# dump on stderr; for a stdio server that lands in the runtime log on every
# connect and revival. The connection registry, its health pings and the
# desktop session replacement are built on handshake-era sessions, so every
# connection opens with the handshake. Adopting stateless sessions is its own
# change.
CONNECT_MODE = "legacy"


def runtime_mcp_toolset(client: Any, **kwargs: Any) -> MCPToolset:
    """``MCPToolset(client, **kwargs)``, connecting with the initialize handshake.

    The SDK's session-safe subclass: a server whose session died (an HTTP
    server that went away) neither fails the holder that releases it last nor
    comes back with the dead session's cached tool lists.
    """
    # Imported on use: pydantic_ai.mcp loads FastMCP's client stack, and the
    # global pool connects in the background, after the daemon is ready.
    from cairnly_sdk.mcp.clients import toolset_class

    toolset = toolset_class()(client, **kwargs)
    # A public attribute of fastmcp's Client, read when it connects. Setting it
    # here keeps the client pydantic-ai builds (and the message handler it
    # installs to refresh cached tool lists).
    toolset.client.mode = CONNECT_MODE
    return toolset
