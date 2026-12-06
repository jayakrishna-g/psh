"""Memory as a plugin: its tools and the routes the desktop reads it through."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from fastapi import APIRouter
from local_runtime.harness.capabilities.memory.provider import build_memory_capabilities
from local_runtime.harness.modes import resolve_profile
from local_runtime.plugins.api import PluginContext, CairnlyPlugin
from local_runtime.schemas.harness import MemoryCapabilityContext
from pydantic_ai.capabilities import AbstractCapability


class MemoryPlugin(CairnlyPlugin):
    name = "memory"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        agent = ctx.agent
        runtime = agent.runtime if agent is not None else None
        return build_memory_capabilities(
            MemoryCapabilityContext(
                repository=getattr(runtime, "memory_repository", None),
                store=getattr(runtime, "memory_store", None),
                writable=not resolve_profile(agent.mode if agent is not None else None).hide_mutating_tools,
            )
        )

    def routes(self, ctx: PluginContext) -> APIRouter:
        # Imported here: the route dependencies import the session manager,
        # which imports the plugins.
        from local_runtime.harness.capabilities.memory.router import router

        return router
