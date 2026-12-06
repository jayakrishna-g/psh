"""What a plugin package implements and what the runtime hands it."""

from __future__ import annotations

from collections.abc import Sequence
from contextlib import AsyncExitStack
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel
from pydantic_ai.capabilities import AbstractCapability

# The runtime's own service, there for any plugin that lists it in ``requires``:
# the chat service (``get_chat`` / ``update_chat``).
CHATS = "chats"


@dataclass(frozen=True, kw_only=True)
class AgentInfo:
    """The chat agent capabilities are being built for."""

    chat_id: str | None = None
    workspace_id: str | None = None
    workspace_root: Path | None = None
    mode: str | None = None
    incognito: bool = False
    user_id: str | None = None
    # The chat's record as the agent was built; read later state through ``CHATS``.
    chat: Any = field(default=None, repr=False)
    # The runtime's own build inputs (its stores, the user's time zone), for
    # the built-in plugins. Not part of the plugin API: it changes with the runtime.
    runtime: Any = field(default=None, repr=False)


@dataclass(frozen=True)
class PluginContext:
    """One plugin's view of the runtime."""

    name: str
    data_dir: Path
    # An instance of the plugin's settings_model(), or None without one.
    settings: Any = None
    # Set only while ``capabilities`` is called.
    agent: AgentInfo | None = None
    _requires: frozenset[str] = frozenset()
    _provides: frozenset[str] = frozenset()
    _services: dict[str, Any] = field(default_factory=dict)

    def service(self, name: str) -> Any:
        """A service another plugin provides. It must be listed in ``requires``."""
        if name not in self._requires:
            raise LookupError(f"{self.name} uses the service {name!r} without listing it in requires")
        return self._services[name]

    def provide(self, name: str, service: Any) -> None:
        """Offer a service listed in ``provides``; call this from ``start``."""
        if name not in self._provides:
            raise LookupError(f"{self.name} offers the service {name!r} without listing it in provides")
        self._services[name] = service

    def for_agent(self, agent: AgentInfo) -> PluginContext:
        return replace(self, agent=agent)


class CairnlyPlugin:
    """Base for the object a ``cairnly.plugins`` entry point names.

    Every method has a default, so a plugin overrides only what it adds.
    """

    name: str = ""
    provides: tuple[str, ...] = ()
    requires: tuple[str, ...] = ()

    def settings_model(self) -> type[BaseModel] | None:
        """Model for this plugin's ``[plugins.settings.<name>]`` table."""
        return None

    def capability_types(self) -> Sequence[type[AbstractCapability[Any]]]:
        """Capability classes config can name by their serialization name."""
        return ()

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        """Capabilities for one chat agent; called for every agent built."""
        return ()

    def routes(self, ctx: PluginContext) -> APIRouter | None:
        """Routes, served under ``/api/plugins/<name>`` behind the runtime's token."""
        return None

    async def start(self, ctx: PluginContext) -> AsyncExitStack | None:
        """Start the plugin. Exiting the returned stack must undo everything."""
        return None
