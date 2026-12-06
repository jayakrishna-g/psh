"""Inline HTML pages as a plugin: drawn by the desktop app inside the chat."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.artifact.render import DesktopArtifactRenderer
from local_runtime.harness.capabilities.inline_html.capability import InlineHtmlCapability
from local_runtime.plugins.api import PluginContext, CairnlyPlugin
from pydantic_ai.capabilities import AbstractCapability


class InlineHtmlPlugin(CairnlyPlugin):
    name = "inline_html"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        # Offered in a chat with the desktop attached. The pages write nothing
        # and live in the chat's history, so plan mode and incognito keep them.
        agent = ctx.agent
        runtime = agent.runtime if agent is not None else None
        desktop = next(iter(getattr(runtime, "desktop_mcp", None) or []), None)
        if agent is None or agent.chat_id is None or desktop is None:
            return []
        return [
            InlineHtmlCapability(
                renderer=DesktopArtifactRenderer(desktop[1]),
                can_see_images=bool(getattr(runtime, "can_see_images", False)),
            )
        ]
