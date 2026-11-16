"""How far a run had got: the reply streamed, the calls that finished, and the
history to save when a stop or failure ends it early."""

from __future__ import annotations

from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.chat.turn_progress import TurnProgress, furthest_history
from local_runtime.persistence.chat.history_codec import merge_adjacent_messages
from pydantic_ai.messages import (
    FunctionToolResultEvent,
    ModelRequest,
    ModelResponse,
    PartStartEvent,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)


async def _drain(progress: TurnProgress, history: list[Any], *events: Any) -> None:
    async def stream() -> AsyncIterator[Any]:
        for event in events:
            yield event

    async for _ in progress.wrap_run_event_stream(SimpleNamespace(messages=history), stream=stream()):
        pass


def _call(tool: str, call_id: str) -> ToolCallPart:
    return ToolCallPart(tool_name=tool, args={}, tool_call_id=call_id)


def _result(tool: str, call_id: str, content: str) -> ToolReturnPart:
    return ToolReturnPart(tool_name=tool, content=content, tool_call_id=call_id)


@pytest.mark.asyncio
async def test_a_reply_the_history_already_holds_is_not_saved_again() -> None:
    progress = TurnProgress()
    history: list[Any] = [ModelRequest(parts=[UserPromptPart(content="go")])]
    await progress.before_model_request(SimpleNamespace(messages=history), None)
    await _drain(progress, history, PartStartEvent(index=0, part=TextPart(content="Running the tests.")))

    reply = progress.unsaved_reply()
    assert reply is not None and reply.parts[0].content == "Running the tests."

    # The reply lands, then its tool results: a stop now (say, while the next
    # request is compacted) has no reply of its own to save.
    history.append(ModelResponse(parts=[TextPart(content="Running the tests."), _call("run", "c1")]))
    assert progress.unsaved_reply() is None
    history.append(ModelRequest(parts=[_result("run", "c1", "passed")]))
    assert progress.unsaved_reply() is None


@pytest.mark.asyncio
async def test_calls_that_finished_keep_their_results() -> None:
    progress = TurnProgress()
    prompt = ModelRequest(parts=[UserPromptPart(content="commit and test")])
    reply = ModelResponse(parts=[_call("commit", "c1"), _call("test", "c2")])
    history: list[Any] = [prompt, reply]
    # The commit finished; the tests were still running.
    committed = _result("commit", "c1", "committed")
    await _drain(progress, history, FunctionToolResultEvent(committed))

    kept = progress.with_finished_results(history)

    assert kept == [prompt, reply, ModelRequest(parts=[committed])]
    assert progress.with_finished_results([prompt]) == [prompt]


def test_the_checkpoint_is_read_as_it_was_sent() -> None:
    prompt = ModelRequest(parts=[UserPromptPart(content="go")])
    approved = ModelRequest(parts=[_result("deploy", "c1", "approved and run")])
    call = ModelResponse(parts=[_call("verify", "c2")])
    results = ModelRequest(parts=[_result("verify", "c2", "healthy")])
    # A resumed run's live list holds the two requests it sent as one, and was
    # rolled back before the request that failed; the checkpoint has it.
    live = [prompt, approved, call]
    checkpoint = [*merge_adjacent_messages([prompt, approved]), call, results]

    assert furthest_history(live, checkpoint) == [prompt, approved, call, results]
    assert furthest_history(live, [prompt]) == live
    assert furthest_history(None, checkpoint) == checkpoint
    assert furthest_history(live, None) == live
