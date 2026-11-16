"""The delegation tools the parent model sees.

Upstream calls them ``task``, ``check_task`` and ``hard_cancel_task``, and its
``task`` takes the whole assignment as its ``description``. In a chat, a Task
is any background work, a command or a subagent, and ``task_listen`` and
``list_tasks`` cover both kinds. So, as in opencode and DeepSeek Harness, the
tools that start and manage a subagent say so, and ``subagent`` takes a short
``description`` for the user apart from the ``prompt`` the subagent works on.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, TypedDict

from local_runtime.harness.capabilities.subagent import foreground
from pydantic import TypeAdapter
from pydantic_ai.tools import RunContext, ToolDefinition
from pydantic_ai.toolsets import WrapperToolset
from pydantic_ai.toolsets.abstract import ToolsetTool

SUBAGENT_TOOL = "subagent"
CHECK_SUBAGENT_TOOL = "check_subagent"
STOP_SUBAGENT_TOOL = "stop_subagent"
# New name to the upstream tool it replaces.
UPSTREAM_TOOL_NAMES = {
    SUBAGENT_TOOL: "task",
    CHECK_SUBAGENT_TOOL: "check_task",
    STOP_SUBAGENT_TOOL: "hard_cancel_task",
}
# The parent waits inside ``subagent`` and is notified about handed-off
# children, so these upstream tools would only block it or duplicate
# ``list_tasks``.
HIDDEN_DELEGATION_TOOLS = frozenset({"wait_tasks", "list_active_tasks", "soft_cancel_task"})

SUBAGENT_TOOL_DESCRIPTION = f"""\
Delegate a self-contained task to a subagent. It runs with its own context and \
tools; it cannot see this conversation, so the prompt must include every file \
path, name, constraint and expected result it needs.

This call waits up to {int(foreground.SUBAGENT_FOREGROUND_TIMEOUT_SECONDS)} seconds. \
A quick task returns its result here. Longer work continues in the background \
under the returned ID, and you are notified when it finishes, fails or is \
stopped: keep working or finish your turn, without polling. If the subagent \
asks you a question, the call or a later notification returns it; reply with \
answer_subagent. Read progress with {CHECK_SUBAGENT_TOOL} and stop it with \
{STOP_SUBAGENT_TOOL}. Call {SUBAGENT_TOOL} several times in one response for \
independent work; they run concurrently. Combine their results before \
presenting them; do not relay raw output. Do not delegate trivial work, or work \
that needs back-and-forth with the user."""
# Upstream's wording assumes its async mode and soft cancellation.
HELPER_TOOL_DESCRIPTIONS = {
    CHECK_SUBAGENT_TOOL: (
        "Check a subagent by its ID: its status (running, waiting_for_answer, "
        "completed, failed or cancelled) and its result once it has finished. You "
        "are notified when a background subagent finishes, so use this only when "
        "you need its progress now."
    ),
    STOP_SUBAGENT_TOOL: (
        "Stop a running subagent by its ID, when its work is no longer needed."
    ),
}


class SubagentArgs(TypedDict):
    description: str
    prompt: str
    subagent_type: str


_SUBAGENT_ARGS = TypeAdapter(SubagentArgs)


@dataclass
class DelegationToolset(WrapperToolset[Any]):
    """Upstream's delegation toolset under the names and arguments above."""

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        new_names = {upstream: name for name, upstream in UPSTREAM_TOOL_NAMES.items()}
        tools: dict[str, ToolsetTool[Any]] = {}
        for upstream_name, tool in (await super().get_tools(ctx)).items():
            if upstream_name in HIDDEN_DELEGATION_TOOLS:
                continue
            name = new_names.get(upstream_name, upstream_name)
            tool_def = replace(tool.tool_def, name=name)
            if name == SUBAGENT_TOOL:
                tool_def = _subagent_tool_definition(tool_def)
                tool = replace(tool, args_validator=_SUBAGENT_ARGS.validator, args_validator_func=None)
            elif name in HELPER_TOOL_DESCRIPTIONS:
                tool_def = replace(tool_def, description=HELPER_TOOL_DESCRIPTIONS[name])
            tools[name] = replace(tool, toolset=self, tool_def=tool_def)
        return tools

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[Any], tool: ToolsetTool[Any]
    ) -> Any:
        upstream_name = UPSTREAM_TOOL_NAMES.get(name, name)
        if name == SUBAGENT_TOOL:
            # Upstream's ``description`` is the subagent's assignment; the
            # label reached the runner as the delegation's description.
            tool_args = {**tool_args, "description": tool_args["prompt"]}
            del tool_args["prompt"]
        return await super().call_tool(
            upstream_name,
            tool_args,
            replace(ctx, tool_name=upstream_name),
            replace(tool, tool_def=replace(tool.tool_def, name=upstream_name)),
        )


def _subagent_tool_definition(tool_def: ToolDefinition) -> ToolDefinition:
    """``subagent``: a label for the user, the prompt and who does it."""
    upstream = tool_def.parameters_json_schema.get("properties", {})
    _, separator, subagents = (tool_def.description or "").partition("\n\nAvailable subagent types:")
    return replace(
        tool_def,
        description=SUBAGENT_TOOL_DESCRIPTION + separator + subagents,
        parameters_json_schema={
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": "A short label of 3-5 words for the work, shown to the user.",
                },
                "prompt": {
                    "type": "string",
                    "description": (
                        "The complete task for the subagent. It cannot see this "
                        "conversation, so include everything it needs."
                    ),
                },
                "subagent_type": upstream.get("subagent_type", {"type": "string"}),
            },
            "required": ["description", "prompt", "subagent_type"],
            "additionalProperties": False,
        },
    )
