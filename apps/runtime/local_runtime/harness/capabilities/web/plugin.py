"""Web fetch and search as a plugin."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.web.provider import (
    WebCapabilityContext,
    build_web_capabilities,
)
from local_runtime.plugins.api import PluginContext, ZodPlugin
from pydantic_ai.capabilities import AbstractCapability


class WebPlugin(ZodPlugin):
    name = "web"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        return build_web_capabilities(WebCapabilityContext())
