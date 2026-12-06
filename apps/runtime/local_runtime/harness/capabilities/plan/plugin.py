"""Plans as a plugin: the plan tools and the routes the desktop's plan panel uses."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from fastapi import APIRouter
from local_runtime.harness.capabilities.plan.capability import PlanCapability
from local_runtime.harness.modes import resolve_profile
from local_runtime.plugins.api import PluginContext, CairnlyPlugin
from pydantic_ai.capabilities import AbstractCapability


class PlanPlugin(CairnlyPlugin):
    name = "plan"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        agent = ctx.agent
        runtime = agent.runtime if agent is not None else None
        return [
            PlanCapability(
                workspace_id=agent.workspace_id if agent is not None else None,
                chat_id=agent.chat_id if agent is not None else None,
                plan_store=getattr(runtime, "plan_store", None),
                meta_store=getattr(runtime, "meta_store", None),
                message_store=getattr(runtime, "message_store", None),
                expose_writer=resolve_profile(agent.mode if agent is not None else None).expose_plan_writer,
            )
        ]

    def routes(self, ctx: PluginContext) -> APIRouter:
        # Imported here: the route dependencies import the session manager,
        # which imports the plugins.
        from local_runtime.harness.capabilities.plan.router import router

        return router
