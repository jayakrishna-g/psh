"""A scripted LLM mocker for integration tests.

The runtime's capability stack always drives the model through ``request_stream``
(``wrap_model_request``), so a usable mock must provide a pydantic-ai
``FunctionModel`` ``stream_function``. ``ScriptedLLM`` returns one queued step per
model turn — either streamed text or a set of tool calls — and **records every
message array it was asked to complete**, so a test can assert exactly what
reached the "LLM" (system instructions, prior history, and tool results).

Example::

    llm = ScriptedLLM([
        tool_step("write", {"path": "a.txt", "content": "hi"}),
        text_step("done"),
    ])
    agent = Agent(llm.model, capabilities=caps, deps_type=HarnessDeps,
                  output_type=[str, DeferredToolRequests])
    result = await agent.run("write a.txt", deps=deps)
    assert llm.steps_taken == 2
    assert tool_returns(llm.received[1])  # tool result fed back on step 2
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import AgentInfo, DeltaToolCall, FunctionModel

from tests.runtime_notes import is_time_notice


@dataclass
class ToolCall:
    name: str
    args: dict[str, Any]
    call_id: str = "call-1"


@dataclass
class Step:
    """One model turn: either ``text`` (streamed in ``chunks`` deltas) or one or
    more ``tools`` (emitted as streaming tool-call deltas)."""

    text: str | None = None
    tools: list[ToolCall] = field(default_factory=list)
    chunks: int = 1
    block: bool = False  # after streaming, await forever (until cancelled)
    error: bool = False  # after streaming, raise — models a mid-turn model failure
    error_message: str = "scripted model failure"


def text_step(text: str, *, chunks: int = 1, block: bool = False) -> Step:
    return Step(text=text, chunks=chunks, block=block)


def error_step(message: str = "scripted model failure", *, text: str = "") -> Step:
    """The model streams ``text`` (if any) then raises — an incomplete turn."""
    return Step(text=text, error=True, error_message=message)


def tool_step(name: str, args: dict[str, Any], call_id: str = "call-1") -> Step:
    return Step(tools=[ToolCall(name, args, call_id)])


def tools_step(*calls: ToolCall) -> Step:
    return Step(tools=list(calls))


def tool(name: str, args: dict[str, Any], call_id: str = "call-1") -> ToolCall:
    return ToolCall(name, args, call_id)


class ScriptedLLM:
    """A scripted pydantic-ai model that records the messages it receives.

    Pass ``record=False`` for long-running loops (leak soaks): ``received``
    retains a full copy of the message array per call, so a soak of N turns
    keeps O(N²) model messages alive and drowns the very signal the soak
    exists to measure.
    """

    def __init__(self, steps: list[Step], *, record: bool = True) -> None:
        self._steps = list(steps)
        self.received: list[list[ModelMessage]] = []
        self._record = record
        self._i = 0

    @property
    def model(self) -> FunctionModel:
        # Both call paths: turns stream (``stream_function``), but a
        # compaction's summary request is a plain ``Agent.run`` — non-streamed —
        # and FunctionModel asserts it has a ``function`` for those.
        return FunctionModel(function=self._function, stream_function=self._stream)

    @property
    def steps_taken(self) -> int:
        return self._i

    @property
    def last_messages(self) -> list[ModelMessage]:
        return self.received[-1] if self.received else []

    def _function(self, messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        """The same step playback as ``_stream``, as one complete response.

        Non-streamed request path (summary/compaction agents). ``block`` is
        stream-only: a blocking step yields its text instead of hanging.
        """
        if self._record:
            self.received.append(list(messages))
        step = self._steps[min(self._i, len(self._steps) - 1)]
        self._i += 1
        if step.error:
            raise RuntimeError(step.error_message)
        if step.tools:
            return ModelResponse(
                parts=[
                    ToolCallPart(name=call.name, args=call.args, tool_call_id=call.call_id)
                    for call in step.tools
                ]
            )
        return ModelResponse(parts=[TextPart(content=step.text or "")])

    async def _stream(
        self, messages: list[ModelMessage], info: AgentInfo
    ) -> AsyncIterator[Any]:
        if self._record:
            self.received.append(list(messages))
        step = self._steps[min(self._i, len(self._steps) - 1)]
        self._i += 1
        if step.tools:
            yield {
                idx: DeltaToolCall(
                    name=call.name,
                    json_args=json.dumps(call.args),
                    tool_call_id=call.call_id,
                )
                for idx, call in enumerate(step.tools)
            }
            return
        text = step.text or ""
        if text:
            n = max(1, step.chunks)
            size = max(1, (len(text) + n - 1) // n)
            for idx, start in enumerate(range(0, len(text), size)):
                if idx:
                    # Yield control so pydantic-ai emits a distinct stream delta
                    # per chunk instead of coalescing them into one blob.
                    await asyncio.sleep(0)
                yield text[start : start + size]
        if step.block:
            # Stream the partial response, then hang until the turn is cancelled
            # (request_stop) — models a mid-response interruption.
            await asyncio.Event().wait()
        if step.error:
            # Stream the partial response, then fail — an incomplete turn.
            raise RuntimeError(step.error_message)
        if not text:
            yield ""


# ── assertion helpers over a captured message array ────────────────────────


def user_prompts(messages: list[ModelMessage]) -> list[str]:
    """UserPromptPart contents (strings), in order, without the runtime's
    notices of the current time."""
    out: list[str] = []
    for msg in messages:
        if isinstance(msg, ModelRequest):
            for part in msg.parts:
                if (
                    isinstance(part, UserPromptPart)
                    and isinstance(part.content, str)
                    and not is_time_notice(part.content)
                ):
                    out.append(part.content)
    return out


def assistant_texts(messages: list[ModelMessage]) -> list[str]:
    """Assistant TextPart contents, in order."""
    out: list[str] = []
    for msg in messages:
        if isinstance(msg, ModelResponse):
            for part in msg.parts:
                if isinstance(part, TextPart):
                    out.append(part.content)
    return out


def tool_returns(messages: list[ModelMessage]) -> list[str]:
    """Tool-return contents fed back to the model, stringified, in order."""
    out: list[str] = []
    for msg in messages:
        if isinstance(msg, ModelRequest):
            for part in msg.parts:
                if isinstance(part, ToolReturnPart):
                    out.append(
                        part.content
                        if isinstance(part.content, str)
                        else str(part.content)
                    )
    return out
