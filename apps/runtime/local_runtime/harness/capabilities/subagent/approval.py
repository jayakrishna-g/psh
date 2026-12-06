"""Resolve child console approvals inside the delegated tool call.

The upstream subagent runner does not resume DeferredToolRequests. Use the
runtime's existing in-tool elicitation channel instead, which also fails closed
for non-interactive callers and cleans up pending requests on cancellation.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from typing import Any

from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.tools._elicitation import elicit
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.tools import RunContext
from pydantic_ai.toolsets import ToolsetTool, WrapperToolset

SUBAGENT_APPROVAL_SERVER_ALIAS = "subagents"
SUBAGENT_APPROVAL_SCHEMA_KEY = "x-cairnly-subagent-approval"


def is_subagent_command_approval(request: Any) -> bool:
    """Whether an elicitation is a child's command approval from this toolset."""
    schema = getattr(request, "requested_schema", None)
    return (
        getattr(request, "server_alias", None) == SUBAGENT_APPROVAL_SERVER_ALIAS
        and isinstance(schema, dict)
        and isinstance(schema.get(SUBAGENT_APPROVAL_SCHEMA_KEY), dict)
    )


@dataclass
class SubAgentApprovalToolset(WrapperToolset[HarnessDeps]):
    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[HarnessDeps],
        tool: ToolsetTool[HarnessDeps],
    ) -> Any:
        try:
            return await super().call_tool(name, tool_args, ctx, tool)
        except PermissionError as exc:
            return f"Error: {exc}"
        except ApprovalRequired:
            response = await elicit(
                server_alias=SUBAGENT_APPROVAL_SERVER_ALIAS,
                message=(
                    f"Allow the subagent to run {name} in this workspace?\n"
                    f"{json.dumps(tool_args, ensure_ascii=False)}"
                ),
                requested_schema={
                    "type": "object",
                    "properties": {"approved": {"type": "boolean", "title": "Allow this command"}},
                    "required": ["approved"],
                    SUBAGENT_APPROVAL_SCHEMA_KEY: {
                        "tool_call_id": ctx.tool_call_id or name,
                        "task_id": (getattr(ctx.deps, "_subagent_state", None) or {}).get("task_id"),
                        "tool_name": name,
                        "args": tool_args,
                    },
                },
            )
            if (
                response is None
                or response.action != "accept"
                or not response.content
                or response.content.get("approved") is not True
            ):
                return "Command not executed: approval was declined or unavailable."
            return await super().call_tool(
                name, tool_args, replace(ctx, tool_call_approved=True), tool
            )
