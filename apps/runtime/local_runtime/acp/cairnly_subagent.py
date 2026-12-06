"""Cairnly's sub-agent, for an external agent to hand work to.

An ACP chat runs on the agent's provider. ``subagent`` on the ``cairnly`` MCP
server lets that agent delegate a self-contained task to Cairnly's harness on the
chat's Cairnly model instead: the general-purpose sub-agent a native Cairnly run
delegates to (``subagents-pydantic-ai``, built by ``build_runtime_subagent``),
with the same tools (``build_subagent_toolsets``: read, search and commands,
in the chat's mode and under its permissions) and the same live activity in
the ``subagent`` tool card. A command that needs approval asks in the approval
sheet through the turn's elicitation channel, as a native child's does. Only
the child's final answer goes back to the agent.

The model, folder and permissions come from a hidden Cairnly agent built for the
chat (its composer preferences: the Cairnly model and mode), which is never run
itself. It gets a private lifecycle, so its build cannot move the chat's own
state, and no desktop connection: the ACP chat holds the chat's one.
"""

from __future__ import annotations

import contextlib
import contextvars
import dataclasses
import uuid
from collections.abc import Generator
from typing import Any

from subagents_pydantic_ai.prompts import get_task_instructions_prompt
from cairnly_sdk.mcp.elicitation import (
    reset_current_elicitation_emitter,
    set_current_elicitation_emitter,
)

from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.services import ChatServices
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.customization import load_customization_for_agent
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.capabilities.subagent.events import (
    _current_subagent_depth,
    _current_subagent_description,
    _current_subagent_parent_call_id,
    _current_subagent_task_id,
)
from local_runtime.harness.capabilities.subagent.provider import (
    build_general_purpose_subagent,
    build_subagent_toolsets,
    workspace_root_toolset,
)
from local_runtime.harness.capabilities.subagent.runner import build_runtime_subagent
from local_runtime.harness.capabilities.subagent.tool_surface import SUBAGENT_TOOL
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import resolve_mode

__all__ = [
    "SUBAGENT_DESCRIPTION",
    "SUBAGENT_INSTRUCTIONS",
    "SUBAGENT_TIME_LIMIT_SECONDS",
    "SUBAGENT_TOOL",
    "TurnChannels",
    "CairnlySubAgent",
    "subagent_services",
]

SUBAGENT_DESCRIPTION = (
    "Hand a self-contained task to Cairnly's general-purpose sub-agent. It runs on "
    "Cairnly's own model, not yours, in the same folder, with read, search and "
    "command tools, and returns its final answer. It does not see this "
    "conversation: put everything it needs in `prompt` (the goal, the files, "
    "what to report back). Use it for research, reading and summarising, or "
    "checks you want done without spending your own model. It has four minutes: "
    "give it one focused task, and split bigger work into several calls. "
    "`description` is a short label (3-6 words) shown to the user."
)
# In the guidance: an agent with its own sub-agents otherwise reaches for them
# (Codex's spawn_agent) when the user asks for "subagents".
SUBAGENT_INSTRUCTIONS = (
    "## Cairnly's sub-agent\n"
    "`subagent` on the `cairnly` MCP server runs a focused task on Cairnly's own model, at no "
    "cost to your own. When the user asks for a sub-agent, a Cairnly sub-agent, or to "
    "delegate or parallelise work, use it instead of your own sub-agent tools. It "
    "does not see this conversation, so give each call a complete, self-contained "
    "prompt; it has about four minutes per call, so split broad work (one area of "
    "the code per call, say) and run calls in parallel when they are independent."
)
# Inside the tool-call timeouts agents apply (Codex waits 300 s), so the
# agent gets an answer rather than a timeout while the child keeps running.
SUBAGENT_TIME_LIMIT_SECONDS = 240


@dataclasses.dataclass
class TurnChannels:
    """What a turn's run binds and a bridged call runs without: its stream and
    the elicitation channel (both context variables of the turn's task)."""

    stream: Any
    elicitation: Any


def subagent_services(services: ChatServices) -> ChatServices:
    """The chat's services for its hidden Cairnly agent."""
    return dataclasses.replace(
        services, lifecycle_publisher=None, lifecycle_snapshot_reader=None, desktop_mcp=None
    )


@contextlib.contextmanager
def _bound(
    channels: TurnChannels, *, task_id: str, parent_call_id: str, label: str
) -> Generator[None]:
    stream = bind_turn_stream(channels.stream)
    elicitation = set_current_elicitation_emitter(channels.elicitation)
    resets: list[tuple[contextvars.ContextVar[Any], contextvars.Token[Any]]] = [
        (_current_subagent_task_id, _current_subagent_task_id.set(task_id)),
        (_current_subagent_parent_call_id, _current_subagent_parent_call_id.set(parent_call_id)),
        (_current_subagent_description, _current_subagent_description.set(label)),
        (_current_subagent_depth, _current_subagent_depth.set(1)),
    ]
    try:
        yield
    finally:
        for var, token in reversed(resets):
            var.reset(token)
        reset_current_elicitation_emitter(elicitation)
        reset_turn_stream(stream)


class CairnlySubAgent(ChatAgent):
    """The chat's Cairnly runtime, built for its sub-agents and never run itself."""

    async def run_task(
        self, *, description: str, prompt: str, channels: TurnChannels, parent_call_id: str
    ) -> str:
        await self._ensure_built()
        if self._model is None or self._backend is None:
            raise RuntimeError("Cairnly's model is unavailable for this chat")
        config = build_general_purpose_subagent(
            subagent_model=self._model,
            context_window=self._context_window,
            compact_threshold=self._compact_threshold,
        )
        # Nothing can answer ask_parent: the agent that called is waiting on this.
        config["can_ask_questions"] = False
        child = build_runtime_subagent(config, default_model=self._model)
        capabilities = self._capabilities or []
        # As a native run's children: the console's narrowed permissions and
        # its Auto-mode reviewer, so delegating widens nothing.
        permissions = next(
            (c.permissions for c in capabilities if isinstance(c, HarnessConsoleCapability)),
            self._permissions,
        )
        auto_review = next(
            (r for c in capabilities if (r := getattr(c, "auto_review", None)) is not None), None
        )
        toolsets = [
            workspace_root_toolset(),
            *build_subagent_toolsets(
                permissions, mode=resolve_mode(self._harness_mode), auto_review=auto_review
            ),
        ]
        deps = HarnessDeps(
            backend=self._backend,
            personalization=load_customization_for_agent(self._settings.resolved_data_dir),
            user_id=self._user_id,
            user_email=self._user_email,
            chat_id=self.chat_id,
            message_id=f"subagent_{uuid.uuid4().hex}",
        )
        task = get_task_instructions_prompt(prompt, can_ask_questions=False)
        with _bound(
            channels,
            task_id=uuid.uuid4().hex[:8],
            parent_call_id=parent_call_id,
            label=description,
        ):
            result = await child.run(task, deps=deps, toolsets=toolsets)
        return str(result.output)
