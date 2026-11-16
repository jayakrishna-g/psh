"""Cross-cutting harness capabilities."""

from __future__ import annotations

import traceback
from collections.abc import AsyncIterable
from dataclasses import dataclass, field, replace
from typing import Any

import structlog
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.usage import usage_payload_from_obj
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import ValidatedToolArgs
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import RunContext, ToolDefinition
from pydantic_ai.toolsets import (
    AbstractToolset,
    ToolsetTool,
    WrapperToolset,
)

logger = structlog.get_logger(__name__)


@dataclass
class RequestUsageEventCapability(AbstractCapability[HarnessDeps]):
    """Emit a usage boundary after every model request stream.

    pydantic-ai 1.x exposes the finished response on the model-request stream,
    so the boundary follows that stream directly. v2 does not; there the
    response is captured in ``after_model_request`` (which runs once the
    model stream has ended) and the boundary leads the next node's stream —
    still ahead of the tool calls or final result that response produced.
    """

    _pending_response: Any = field(default=None, init=False, repr=False)
    _reported_from_stream: bool = field(default=False, init=False, repr=False)

    async def for_run(self, ctx: RunContext[HarnessDeps]) -> RequestUsageEventCapability:
        return type(self)()

    async def after_model_request(
        self,
        ctx: RunContext[HarnessDeps],
        *,
        request_context: Any,
        response: Any,
    ) -> Any:
        if self._reported_from_stream:
            self._reported_from_stream = False
        else:
            self._pending_response = response
        return response

    async def wrap_run_event_stream(
        self,
        ctx: RunContext[HarnessDeps],
        *,
        stream: AsyncIterable[Any],
    ) -> AsyncIterable[Any]:
        pending, self._pending_response = self._pending_response, None
        if (event := _usage_event(pending)) is not None:
            yield event

        async for event in stream:
            yield event

        if (event := _usage_event(getattr(stream, "response", None))) is not None:
            self._reported_from_stream = True
            yield event


def _usage_event(response: Any) -> dict[str, Any] | None:
    usage = usage_payload_from_obj(getattr(response, "usage", None))
    if usage is None:
        return None
    finish_reason = getattr(response, "finish_reason", None)
    if finish_reason:
        usage["finish_reason"] = finish_reason
    return {"type": "usage", "_request_usage": True, **usage}


@dataclass
class _RetryFloorToolset(WrapperToolset[HarnessDeps]):
    retry_floor: int = 3

    async def get_tools(self, ctx: RunContext[HarnessDeps]) -> dict[str, ToolsetTool[HarnessDeps]]:
        tools = await super().get_tools(ctx)
        if self.retry_floor <= 0:
            return tools
        return {
            name: (
                tool
                if tool.max_retries >= self.retry_floor
                else replace(tool, max_retries=self.retry_floor)
            )
            for name, tool in tools.items()
        }


@dataclass
class ToolRetryFloorCapability(AbstractCapability[HarnessDeps]):
    """Raise low tool retry defaults through Pydantic's toolset wrapper hook."""

    retry_floor: int = 3

    def get_wrapper_toolset(
        self,
        toolset: AbstractToolset[HarnessDeps],
    ) -> AbstractToolset[HarnessDeps] | None:
        if self.retry_floor <= 0:
            return None
        return _RetryFloorToolset(toolset, retry_floor=self.retry_floor)


@dataclass
class ToolErrorShield(AbstractCapability[HarnessDeps]):
    """Feed unexpected tool exceptions back to the model as tool results."""

    def get_serialization_name(self) -> str:  # pragma: no cover - spec plumbing
        return "ToolErrorShield"

    async def on_tool_execute_error(
        self,
        ctx: RunContext[HarnessDeps],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        error: Exception,
    ) -> Any:
        tool_name = tool_def.name
        exc_class = type(error).__name__
        msg = str(error) or exc_class
        logger.info(
            "Tool error suppressed — feeding back to model",
            tool=tool_name,
            error_class=exc_class,
            error=msg,
            call_id=call.tool_call_id,
            traceback=traceback.format_exc(),
        )
        return (
            f"Error running `{tool_name}`: {exc_class}: {msg}\n\n"
            "This tool call failed. Consider whether a different tool or "
            "adjusted arguments would work — don't repeat the same call."
        )
