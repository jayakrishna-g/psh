"""Goal turns through the real server, session manager and history.

The model and the goal's judge are scripted; everything between them is real:
admission, the stream, persistence, and the history the UI and the next model
request are rebuilt from.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.goal import GoalPhase, GoalVerdict, Verdict
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models.function import FunctionModel
from cairnly_sdk.client.session import StreamStatus
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.test_parallel_chat_admission import (
    _seed_chats,
    _use_model,
    admission_manager,  # noqa: F401 - shared production-manager fixture
)


def _latest_prompt(messages: Any) -> str:
    from pydantic_ai.messages import ModelRequest, UserPromptPart

    return next(
        part.content
        for message in reversed(messages) if isinstance(message, ModelRequest)
        for part in reversed(message.parts)
        if isinstance(part, UserPromptPart) and isinstance(part.content, str)
    )


async def _eventually(predicate: Any) -> None:
    async with asyncio.timeout(15):
        while not await predicate():
            await asyncio.sleep(0.02)


@pytest.fixture
async def goal_runtime(admission_manager, seeded, tmp_path, monkeypatch):  # noqa: F811
    manager = admission_manager
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory))
    server.manager = manager
    manager._emit_stream_event = server.emit_to_chat
    manager._start_runtime_turn = server.start_runtime_turn
    await _seed_chats(seeded, tmp_path, ["goal-chat"], ["goal-workspace"])
    prompts: list[str] = []

    async def respond(messages, info):
        prompts.append(_latest_prompt(messages))
        yield f"Turn {len(prompts)} done."

    _use_model(manager, monkeypatch, respond)
    verdicts: list[GoalVerdict] = []

    async def judge(**_kw: Any) -> GoalVerdict:
        return verdicts.pop(0) if verdicts else GoalVerdict(Verdict.MET, "done")

    manager.goal_evaluator = SimpleNamespace(evaluate=judge)
    try:
        yield server, manager, prompts, verdicts
    finally:
        await server.close()


async def _history(manager: Any) -> list[dict[str, Any]]:
    lines = await manager.message_store.read_ui_history(
        workspace_id="goal-workspace", chat_id="goal-chat"
    )
    return load_for_ui(lines, chat_id="goal-chat")


def _finished(server: Any, manager: Any, phase: GoalPhase) -> Any:
    async def check() -> bool:
        record = await manager.goal_store.get("goal-chat")
        return (
            record is not None
            and record.phase is phase
            and "goal-chat" not in server._active_chats
        )

    return check


async def test_a_goal_round_is_runtime_context_and_a_status_line(goal_runtime):
    server, manager, prompts, verdicts = goal_runtime
    verdicts.extend([
        GoalVerdict(Verdict.NOT_YET, "two tests still fail"),
        GoalVerdict(Verdict.MET, "all pass"),
    ])
    await manager.set_goal("goal-chat", "the tests pass")

    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="the tests pass")
    )
    assert ack.accepted
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    # The model read the round as the Runtime's context, not as the user.
    assert prompts[0] == "the tests pass"
    assert prompts[1].startswith('<runtime_context kind="goal" version="1">')
    assert "<what_remains>two tests still fail</what_remains>" in prompts[1]
    # The transcript: the user's message and reply, the verdict that ended
    # round 1, round 2 (a runtime turn, not a user message) and its reply,
    # then the verdict that ended the goal.
    history = await _history(manager)
    assert [m["role"] for m in history] == [
        "user", "assistant", "status", "status", "assistant", "status",
    ]
    first_verdict, round_two, last_verdict = history[2], history[3], history[5]
    assert first_verdict["content"] == "Round 1 · Goal not met, continuing"
    assert first_verdict["metadata"]["kind"] == "goal_verdict"
    assert round_two["content"] == "Goal · round 2 of 24: two tests still fail"
    assert round_two["metadata"]["runtime_event"]["goal"] == {
        "round": 2, "max_rounds": 24, "step": "continue", "instruction": "two tests still fail",
    }
    assert last_verdict["content"] == "Round 2 · Goal met"
    assert "runtime_context" not in str(history)


async def test_resume_starts_a_goal_turn_on_an_idle_chat(goal_runtime):
    server, manager, prompts, _verdicts = goal_runtime
    await manager.set_goal("goal-chat", "the docs build")
    await manager.request_stop("goal-chat")
    paused = await manager.goal_store.get("goal-chat")
    assert paused is not None and paused.phase is GoalPhase.PAUSED

    await manager.resume_goal("goal-chat")
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    assert len(prompts) == 1
    assert prompts[0].startswith('<runtime_context kind="goal" version="1">')
    assert "The user resumed this goal" in prompts[0]
    history = await _history(manager)
    assert [m["role"] for m in history] == ["status", "assistant", "status"]
    assert history[0]["content"] == "Goal resumed"
    assert history[2]["content"] == "Round 1 · Goal met"


async def test_a_resume_as_a_stream_ends_runs_in_a_stream_of_its_own(goal_runtime, monkeypatch):
    """A goal set, paused and resumed while a turn's `done` goes out. That
    stream told the client it was over, so it runs no round; the Resume the
    busy chat turned down starts its turn once the chat is idle."""

    server, manager, prompts, _verdicts = goal_runtime
    emit = server.emit_to_chat
    hooked = False

    async def emit_then_resume(chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        nonlocal hooked
        await emit(chat_id, event_type, payload)
        if event_type == "done" and not hooked:
            hooked = True
            await manager.set_goal("goal-chat", "the docs build")
            await manager.pause_goal("goal-chat")
            await manager.resume_goal("goal-chat")

    monkeypatch.setattr(server, "emit_to_chat", emit_then_resume)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="hello")
    )
    assert ack.accepted
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    assert prompts[0] == "hello"
    assert len(prompts) == 2
    assert "The user resumed this goal" in prompts[1]
    history = await _history(manager)
    # The first stream ended at its own reply: no verdict was judged in it.
    assert [m["role"] for m in history] == ["user", "assistant", "status", "assistant", "status"]
    assert history[2]["content"] == "Goal resumed"


async def test_a_resume_as_a_failed_stream_ends_still_gets_its_turn(goal_runtime, monkeypatch):
    """The queue's hand-off skips failed streams; an owed Resume must not."""

    server, manager, prompts, _verdicts = goal_runtime
    failed = False

    async def respond(messages, info):
        nonlocal failed
        prompts.append(_latest_prompt(messages))
        if not failed:
            failed = True
            raise ValueError("the model fell over")
        yield "Docs build."

    _use_model(manager, monkeypatch, respond)
    emit = server.emit_to_chat
    hooked = False

    async def emit_then_resume(chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        nonlocal hooked
        await emit(chat_id, event_type, payload)
        if event_type == "error" and not hooked:
            hooked = True
            await manager.set_goal("goal-chat", "the docs build")
            await manager.pause_goal("goal-chat")
            await manager.resume_goal("goal-chat")

    monkeypatch.setattr(server, "emit_to_chat", emit_then_resume)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="hello")
    )
    assert ack.accepted
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    assert len(prompts) == 2
    assert "The user resumed this goal" in prompts[1]


async def test_an_owed_turn_starts_after_a_failed_streams_last_cleanup(goal_runtime, monkeypatch):
    """Some failures end a stream twice -- `emit_error`, then the prompt's own
    `finally`. A goal turn started between the two lost its slot to the
    second, and another prompt could take the chat while it still ran."""

    from local_runtime.scratchpad.service import ScratchpadError

    server, manager, prompts, _verdicts = goal_runtime
    run_prompt = manager.run_prompt
    slots: list[bool] = []
    failed = False

    async def fail_once(chat_id: str, **kwargs: Any):
        nonlocal failed
        if not failed:
            failed = True
            await manager.set_goal(chat_id, "the docs build")
            await manager.pause_goal(chat_id)
            await manager.resume_goal(chat_id)  # busy: owed
            raise ScratchpadError("scratch_missing", "attachment is gone", status_code=404)
        async for event in run_prompt(chat_id, **kwargs):
            yield event

    async def respond(messages, info):
        await asyncio.sleep(0.05)
        slots.append("goal-chat" in server._active_chats)
        prompts.append(_latest_prompt(messages))
        yield "Docs build."

    order: list[str] = []
    mark_terminal = server.mark_stream_terminal
    start_turn = server._start_runtime_event_turn

    async def logged_mark(chat_id: str, cleanup: bool = False) -> None:
        if order == ["end"]:
            # Widen the gap between the two ends, where the race lived.
            await asyncio.sleep(0.2)
        order.append("end")
        await mark_terminal(chat_id, cleanup)

    async def logged_start(*args: Any) -> None:
        order.append("start")
        await start_turn(*args)

    monkeypatch.setattr(server, "mark_stream_terminal", logged_mark)
    monkeypatch.setattr(server, "_start_runtime_event_turn", logged_start)
    _use_model(manager, monkeypatch, respond)
    monkeypatch.setattr(manager, "run_prompt", fail_once)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="hello")
    )
    assert ack.accepted
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    assert len(prompts) == 1 and "The user resumed this goal" in prompts[0]
    # Both ends of the failed stream come before the goal turn starts.
    assert order[: order.index("start")] == ["end", "end"], order
    assert slots == [True], "the goal turn kept its stream slot while it ran"


async def test_a_prompt_queued_before_a_resume_runs_first_and_carries_the_goal(
    goal_runtime, monkeypatch,
):
    """Resume pressed as a stream ends, after the user queued a message: the
    message goes first, and its turn carries the armed goal on."""

    server, manager, prompts, _verdicts = goal_runtime
    emit = server.emit_to_chat
    hooked = False

    async def emit_then_resume(chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        nonlocal hooked
        await emit(chat_id, event_type, payload)
        if event_type == "done" and not hooked:
            hooked = True
            queued = await server._submit_prompt(
                "test-client",
                PromptMessage(chat_id="goal-chat", prompt="QUEUED FIRST", enqueue=True),
            )
            assert queued.accepted
            await manager.set_goal("goal-chat", "the docs build")
            await manager.pause_goal("goal-chat")
            await manager.resume_goal("goal-chat")

    monkeypatch.setattr(server, "emit_to_chat", emit_then_resume)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="hello")
    )
    assert ack.accepted
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))
    await asyncio.sleep(0.2)

    assert prompts == ["hello", "QUEUED FIRST"]


async def test_resume_starts_a_goal_turn_after_a_turn_that_failed(goal_runtime, monkeypatch):
    """An unattended start leaves a failed stream for the user to retry, but
    Play is the user. It used to be turned down there, the goal left armed
    with nothing running it."""

    server, manager, prompts, _verdicts = goal_runtime
    failed = False

    async def respond(messages, info):
        nonlocal failed
        prompts.append(_latest_prompt(messages))
        if not failed:
            failed = True
            raise ValueError("the model fell over")
        yield "Docs build."

    _use_model(manager, monkeypatch, respond)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="goal-chat", prompt="hello")
    )
    assert ack.accepted

    async def errored() -> bool:
        session = await server.stream_store.load("goal-chat")
        return (
            "goal-chat" not in server._active_chats
            and session is not None
            and session.status == StreamStatus.error
        )

    await _eventually(errored)
    await manager.set_goal("goal-chat", "the docs build")
    await manager.request_stop("goal-chat")

    await manager.resume_goal("goal-chat")
    await _eventually(_finished(server, manager, GoalPhase.COMPLETE))

    assert len(prompts) == 2
    assert "The user resumed this goal" in prompts[1]


async def test_a_compaction_during_a_goal_run_keeps_the_goal_in_focus(
    admission_manager, seeded, tmp_path, monkeypatch,  # noqa: F811
):
    """The summarizer's own prompt says only "the overall goal". While a goal
    runs, the compaction is told the condition and what the last check said is
    left, so the summary keeps what the next rounds work from."""

    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["compact-chat"], ["compact-workspace"])
    summarizer_prompts: list[str] = []

    def summarize(messages, info):
        summarizer_prompts.append(_latest_prompt(messages))
        return ModelResponse(parts=[TextPart(content="The auth tests were run; two fail.")])

    async def respond(messages, info):
        yield "Ran the auth tests: two fail."

    monkeypatch.setattr(
        manager.llm_registry,
        "build_model_with_config",
        AsyncMock(return_value=(
            FunctionModel(function=summarize, stream_function=respond),
            LlmModelConfig(llm_id="test-model", model_name="test-model"),
        )),
    )
    async for _event in manager.run_prompt("compact-chat", prompt="look at the auth tests"):
        pass

    await manager.compact_chat("compact-chat")
    record = await manager.set_goal("compact-chat", "every test in tests/auth passes")
    await manager.goal_store.put(
        "compact-chat",
        record.next_revision(last_verdict=GoalVerdict(Verdict.NOT_YET, "two auth tests still fail")),
        expect_revision=record.revision,
    )
    await manager.compact_chat("compact-chat")

    without_goal, with_goal = summarizer_prompts
    assert "Focus especially on" not in without_goal
    assert "Focus especially on" in with_goal
    assert "every test in tests/auth passes" in with_goal
    assert "two auth tests still fail" in with_goal
