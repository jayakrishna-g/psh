"""The current_time tool as a plugin."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.time.capability import TimeCapability
from local_runtime.plugins.api import PluginContext, CairnlyPlugin
from pydantic_ai.capabilities import AbstractCapability


class TimePlugin(CairnlyPlugin):
    name = "time"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        runtime = ctx.agent.runtime if ctx.agent is not None else None
        return [TimeCapability(user_timezone=getattr(runtime, "user_timezone", None))]
