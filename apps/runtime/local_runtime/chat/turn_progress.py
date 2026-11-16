"""How far an agent run had got when it was stopped or failed.

A stop cancels the run, and a failure ends it, before pydantic-ai produces a
result. The recovery checkpoint only holds what the last model request sent,
so the reply being streamed and the tool calls in flight were lost. This
capability keeps a live view of the run's own history and of what was in
flight, so the stop and failure paths can save the turn as it stood.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterable
from typing import Any

from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import (
    FunctionToolResultEvent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    PartDeltaEvent,
    PartStartEvent,
    RetryPromptPart,
    TextPart,
    TextPartDelta,
    ToolCallPart,
    ToolReturnPart,
)

from local_runtime.persistence.chat.history_codec import merge_adjacent_messages


def furthest_history(
    live: list[ModelMessage] | None,
    checkpoint: list[ModelMessage] | None,
) -> list[ModelMessage] | None:
    """The run's history as far as it got, from its live list or its checkpoint.

    The live list holds a reply whose tool calls were running, which the last
    request sent (the checkpoint) doesn't. Between retries of a failed request,
    though, request recovery rolls the live list back to before that request,
    and only the checkpoint still holds the tool results it carried.

    The checkpoint is compared after merging adjacent requests, the way it was
    sent: a resumed run's live list can hold two requests the checkpoint sent
    as one. The live list is kept as it is, because the turn's own messages are
    sliced from it by position, and what the checkpoint holds beyond it is
    added.
    """
    if live is None:
        return checkpoint
    if checkpoint is None:
        return live
    merged_live = merge_adjacent_messages(live)
    merged_checkpoint = merge_adjacent_messages(checkpoint)
    if (
        len(merged_checkpoint) > len(merged_live)
        and merged_checkpoint[: len(merged_live)] == merged_live
    ):
        return [*live, *merged_checkpoint[len(merged_live) :]]
    return live


class TurnProgress(AbstractCapability[Any]):
    """Per-run record of the run's history, streamed reply and tool calls.

    Create one for each run; the state is not reset between runs.
    """

    def __init__(self) -> None:
        # The run's own history list: pydantic-ai appends to it and replaces
        # its contents in place, so this reference stays current.
        self._history: list[ModelMessage] | None = None
        # Text parts of the response being streamed, by part index, and the
        # request that response answers: once the history moves past that
        # request, the response is in it.
        self._reply: dict[int, str] = {}
        self._reply_request: ModelMessage | None = None
        # Tool calls that started and haven't finished, by tool_call_id.
        self._started: dict[str, float] = {}
        # Results of calls that finished, by tool_call_id. pydantic-ai adds a
        # response's results to the history only once all of its calls finish.
        self._finished: dict[str, ToolReturnPart | RetryPromptPart] = {}

    def messages(self) -> list[ModelMessage] | None:
        """The run's history as it stands, or ``None`` before the run started."""
        return list(self._history) if self._history is not None else None

    def unsaved_reply(self) -> ModelResponse | None:
        """The text streamed so far of a reply the run's history doesn't hold yet."""
        if not self._history or self._history[-1] is not self._reply_request:
            return None
        parts = [
            TextPart(content=text)
            for _index, text in sorted(self._reply.items())
            if text.strip()
        ]
        return ModelResponse(parts=parts) if parts else None

    def with_finished_results(self, messages: list[ModelMessage]) -> list[ModelMessage]:
        """``messages`` with the results of calls that finished but aren't in them.

        A stop or failure while one of a response's calls still runs ends the
        run before pydantic-ai adds the results of the others; they ran, so
        they are kept rather than recorded as not run.
        """
        if not messages or not isinstance(messages[-1], ModelResponse):
            return messages
        results = [
            self._finished[part.tool_call_id]
            for part in messages[-1].parts
            if isinstance(part, ToolCallPart) and part.tool_call_id in self._finished
        ]
        return [*messages, ModelRequest(parts=results)] if results else messages

    def running_for(self, tool_call_id: str, now: float | None = None) -> float | None:
        """Seconds a tool call that never finished had been running, else ``None``."""
        started = self._started.get(tool_call_id)
        if started is None:
            return None
        return (time.monotonic() if now is None else now) - started

    async def before_model_request(self, ctx: Any, request_context: Any) -> Any:
        self._history = ctx.messages
        self._reply = {}
        return request_context

    async def wrap_run_event_stream(
        self,
        ctx: Any,
        *,
        stream: AsyncIterable[Any],
    ) -> AsyncIterable[Any]:
        self._history = ctx.messages
        async for event in stream:
            if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart):
                if not self._reply:
                    # The response isn't in the history until it ends.
                    self._reply_request = self._history[-1] if self._history else None
                self._reply[event.index] = event.part.content
            elif (
                isinstance(event, PartDeltaEvent)
                and isinstance(event.delta, TextPartDelta)
                and event.index in self._reply
            ):
                self._reply[event.index] += event.delta.content_delta
            elif isinstance(event, FunctionToolResultEvent) and isinstance(
                event.part, ToolReturnPart | RetryPromptPart
            ):
                self._finished[event.part.tool_call_id] = event.part
            yield event

    async def wrap_tool_execute(
        self,
        ctx: Any,
        *,
        call: Any,
        tool_def: Any,
        args: Any,
        handler: Any,
    ) -> Any:
        self._history = ctx.messages
        self._started[call.tool_call_id] = time.monotonic()
        try:
            result = await handler(args)
        except asyncio.CancelledError:
            # Cancelled mid-run: it stays recorded as running.
            raise
        except BaseException:
            # It ended: a retry, a deferral for approval, or an error.
            self._started.pop(call.tool_call_id, None)
            raise
        self._started.pop(call.tool_call_id, None)
        return result
