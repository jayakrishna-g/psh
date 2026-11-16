"""MCP roots protocol provider for outer agents.

Provides workspace roots to MCP servers via the MCP roots protocol.
When an MCP server sends a ``roots/list`` request, the client responds
with the configured workspace sandbox roots as ``Root`` objects.

This replaces the need to pass ``--allowed-directories`` CLI args to
servers like ``@modelcontextprotocol/server-filesystem`` — they receive
roots dynamically via the protocol and can react to changes at runtime.

Only used by outer agents (local runtime / BFF). The consolidated worker
does not expose workspace roots to its MCP servers.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from mcp import types as mcp_types
from pydantic import BaseModel, Field

if TYPE_CHECKING:  # annotations only
    from mcp.client.session import ClientSession

logger = structlog.get_logger(__name__)


class RootEntry(BaseModel):
    """A single root directory or file exposed to MCP servers."""

    uri: str = Field(description="file:// URI identifying the root.")
    name: str | None = Field(default=None, description="Human-readable name for display.")


class RootsProvider:
    """Provides workspace roots to MCP servers via the MCP roots protocol.

    Usage::

        provider = RootsProvider.from_paths([Path("/home/user/project")])

        # Pass provider.callback as roots_callback to MCP server creation
        # When workspace roots change:
        provider.update_roots([RootEntry(uri="file:///new/path", name="new")])
    """

    def __init__(self, roots: list[RootEntry] | None = None) -> None:
        self._roots: list[RootEntry] = roots or []
        self._sessions: list[ClientSession] = []

    @property
    def roots(self) -> list[RootEntry]:
        """Current list of root entries."""
        return list(self._roots)

    def register_session(self, session: ClientSession) -> None:
        """Register a client session to receive roots change notifications."""
        if session not in self._sessions:
            self._sessions.append(session)

    def unregister_session(self, session: ClientSession) -> None:
        """Unregister a client session from roots change notifications."""
        self._sessions = [s for s in self._sessions if s is not session]

    def update_roots(self, roots: list[RootEntry]) -> None:
        """Update the roots list and notify all registered MCP servers.

        Servers that support the roots protocol will re-request ``roots/list``
        after receiving the notification, picking up the new roots.
        """
        self._roots = roots
        logger.info("Roots updated", count=len(roots))
        for session in self._sessions:
            try:
                asyncio.create_task(
                    self._notify_roots_changed(session),
                    name="roots-changed-notify",
                )
            except RuntimeError:
                logger.debug("No event loop for roots notification, skipping")

    @staticmethod
    async def _notify_roots_changed(session: ClientSession) -> None:
        """Send roots/list_changed notification to an MCP server."""
        try:
            await session.send_roots_list_changed()
        except Exception as exc:
            logger.warning("Failed to notify MCP server of roots change", error=str(exc))

    async def callback(
        self,
        # ``RequestContext[ClientSession, Any]`` on mcp 1, ``ClientRequestContext``
        # on mcp 2: ``Any`` keeps the hints resolvable on both.
        context: Any,
    ) -> mcp_types.ListRootsResult:
        """MCP ``roots/list`` callback.

        Called by the MCP client session when a server requests its roots.
        Returns the current workspace roots as ``Root`` objects.
        """
        mcp_roots = [
            mcp_types.Root(uri=entry.uri, name=entry.name)
            for entry in self._roots
        ]
        logger.debug("Serving roots/list", count=len(mcp_roots))
        return mcp_types.ListRootsResult(roots=mcp_roots)

    @staticmethod
    def from_paths(paths: list[Path]) -> RootsProvider:
        """Create a ``RootsProvider`` from a list of filesystem paths.

        Converts each path to a ``file://`` URI and uses the directory name
        as the human-readable label.
        """
        roots = [
            RootEntry(uri=path.resolve().as_uri(), name=path.name)
            for path in paths
        ]
        return RootsProvider(roots=roots)

    def update_from_paths(self, paths: list[Path]) -> None:
        """Convenience method to update roots from filesystem paths."""
        roots = [
            RootEntry(uri=path.resolve().as_uri(), name=path.name)
            for path in paths
        ]
        self.update_roots(roots)
