"""The chat's own transcript, readable and searchable by the agent, as a plugin."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from local_runtime.harness.capabilities.transcript.capability import TranscriptCapability
from local_runtime.plugins.api import PluginContext, CairnlyPlugin
from pydantic_ai.capabilities import AbstractCapability


class TranscriptPlugin(CairnlyPlugin):
    name = "transcript"

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        agent = ctx.agent
        message_store = getattr(agent.runtime, "message_store", None) if agent is not None else None
        if agent is None or message_store is None or agent.workspace_id is None or agent.chat_id is None:
            return []
        workspace_id, chat_id = agent.workspace_id, agent.chat_id

        async def segments() -> list[Path]:
            return await message_store.transcript_files(workspace_id=workspace_id, chat_id=chat_id)

        return [TranscriptCapability(segments=segments)]
