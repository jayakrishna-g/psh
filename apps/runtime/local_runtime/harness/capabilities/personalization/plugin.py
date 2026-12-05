"""The user's tone and custom instructions as a plugin."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.personalization.capability import PersonalizationCapability
from local_runtime.plugins.api import PluginContext, ZodPlugin
from pydantic_ai.capabilities import AbstractCapability


class PersonalizationPlugin(ZodPlugin):
    name = "personalization"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        return [PersonalizationCapability()]
