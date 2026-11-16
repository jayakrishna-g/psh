"""Sub-agent tracing capabilities."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.capabilities.subagent.events import (
    _current_delegation,
    _current_subagent_depth,
    _current_subagent_description,
    _current_subagent_parent_call_id,
    _current_subagent_task_id,
    _Delegation,
    emit_subagent,
)
from local_runtime.harness.capabilities.subagent.tool_surface import SUBAGENT_TOOL
from local_runtime.harness.deps import HarnessDeps
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import ValidatedToolArgs
from pydantic_ai.exceptions import ApprovalRequired, CallDeferred
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import RunContext, ToolDefinition


@dataclass
class SubAgentTracingCapability(AbstractCapability[HarnessDeps]):
    """Parent-side trace wrapper around every ``subagent`` tool invocation."""

    def get_serialization_name(self) -> str:  # pragma: no cover
        return "SubAgentTracingCapability"

    async def wrap_tool_execute(
        self,
        ctx: RunContext[HarnessDeps],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: Any,
    ) -> Any:
        if tool_def.name != SUBAGENT_TOOL:
            return await handler(args)

        task_id = uuid.uuid4().hex[:8]
        depth_token = _current_subagent_depth.set(_current_subagent_depth.get() + 1)
        id_token = _current_subagent_task_id.set(task_id)
        parent_token = _current_subagent_parent_call_id.set(call.tool_call_id)
        description_token = _current_subagent_description.set(
            args.get("description") if isinstance(args, dict) else None
        )
        delegation = _Delegation()
        delegation_token = _current_delegation.set(delegation)
        try:
            # The child runner owns lifecycle events. Async delegation returns
            # a handle before completion; sync delegation converts errors into
            # strings. Neither return value describes the child's lifecycle.
            try:
                result = await handler(args)
            except (ApprovalRequired, CallDeferred):
                # Auto review can defer the call; the approved call delegates.
                raise
            except Exception as exc:
                if not delegation.launched:
                    await self._report_rejected(args, f"{type(exc).__name__}: {exc}")
                raise
            if not delegation.launched:
                # Upstream rejects an unknown subagent with an error string.
                await self._report_rejected(args, str(result))
            return result
        finally:
            _current_delegation.reset(delegation_token)
            _current_subagent_description.reset(description_token)
            _current_subagent_parent_call_id.reset(parent_token)
            _current_subagent_task_id.reset(id_token)
            _current_subagent_depth.reset(depth_token)

    @staticmethod
    async def _report_rejected(args: ValidatedToolArgs, error: str) -> None:
        values = args if isinstance(args, dict) else {}
        await emit_subagent(
            {
                "kind": "task_started",
                "description": values.get("description"),
                "subagent_type": values.get("subagent_type"),
            }
        )
        await emit_subagent({"kind": "task_error", "error": error})


@dataclass
class SubAgentInternalsCapability(AbstractCapability[HarnessDeps]):
    """Sub-agent-side event wrapper for internal tool calls."""

    def get_serialization_name(self) -> str:  # pragma: no cover
        return "SubAgentInternalsCapability"

    async def wrap_tool_execute(
        self,
        ctx: RunContext[HarnessDeps],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: Any,
    ) -> Any:
        if _current_subagent_task_id.get() is None:
            return await handler(args)

        try:
            args_str = json.dumps(args, default=str)
        except (TypeError, ValueError):
            args_str = str(args)

        await emit_subagent(
            {
                "kind": "tool_call_start",
                "tool_call_id": call.tool_call_id,
                "tool_name": tool_def.name,
                "args": args_str,
            }
        )
        try:
            if tool_def.name == "ask_parent":
                await emit_subagent(
                    {
                        "kind": "task_status",
                        "status": "awaiting_parent",
                        "message": "Waiting for parent response…",
                    }
                )
            result = await handler(args)
        except Exception as exc:
            await emit_subagent(
                {
                    "kind": "tool_result",
                    "tool_call_id": call.tool_call_id,
                    "tool_name": tool_def.name,
                    "result": f"{type(exc).__name__}: {exc}",
                    "is_error": True,
                }
            )
            raise
        await emit_subagent(
            {
                "kind": "tool_result",
                "tool_call_id": call.tool_call_id,
                "tool_name": tool_def.name,
                "result": str(result),
                "is_error": False,
            }
        )
        if tool_def.name == "ask_parent":
            await emit_subagent({"kind": "task_status", "status": "running"})
        return result
