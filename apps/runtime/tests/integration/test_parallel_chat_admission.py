"""Chat admission through the production session manager and agent builder.

Only hosted authentication, model responses and default MCP discovery are
substituted. Agent construction, turn streaming and JSONL persistence are real.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.chat.sessions import SessionManager
from pydantic_ai.messages import ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall
from pydantic_ai.toolsets import FunctionToolset

from tests.integration.admission_harness import (
    assert_completed as _assert_completed,
)
from tests.integration.admission_harness import (
    latest_prompt as _latest_prompt,
)
from tests.integration.admission_harness import (
    run_turn as _run,
)
from tests.integration.admission_harness import (
    seed_chats as _seed_chats,
)
from tests.integration.admission_harness import (
    use_model as _use_model,
)
from tests.integration.conftest import SeededStore
from tests.integration.conftest import admission_manager as admission_manager
from tests.integration.llm_mock import assistant_texts

pytestmark = pytest.mark.concurrency


@pytest.mark.parametrize(
    ("chat_count", "workspace_count"),
    [(3, 1), (3, 3), (12, 3)],
    ids=["same-workspace", "different-workspaces", "more-than-warm-cache-size"],
)
async def test_every_chat_streams_before_any_other_turn_finishes(
    admission_manager: SessionManager,  # noqa: F811 - shared fixture compatibility export
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    chat_count: int,
    workspace_count: int,
) -> None:
    manager = admission_manager
    chat_ids = [f"parallel-{i:02}" for i in range(chat_count)]
    workspace_ids = [f"parallel-ws-{i % workspace_count}" for i in range(len(chat_ids))]
    started = {chat_id: asyncio.Event() for chat_id in chat_ids}
    release = asyncio.Event()

    async def respond(messages, info):
        prompt = _latest_prompt(messages)
        yield f"started-{prompt} "
        await release.wait()
        yield f"finished-{prompt}"

    _use_model(manager, monkeypatch, respond)
    await _seed_chats(seeded, tmp_path, chat_ids, workspace_ids)

    async def run(chat_id: str) -> list[dict]:
        events = []
        async for event in manager.run_prompt(chat_id, prompt=chat_id):
            events.append(event)
            if event.get("type") == "text_delta":
                started[chat_id].set()
        return events

    tasks = [asyncio.create_task(run(chat_id)) for chat_id in chat_ids]
    try:
        try:
            # A liveness bound, not the assertion. `release` is still unset, so a
            # chat queued behind another turn cannot start no matter how long we
            # wait -- what proves admission is the `task.done()` check below.
            # Generous because every chat persists its turn through one SQLite
            # writer, and on a loaded CI disk a dozen of them queue.
            await asyncio.wait_for(
                asyncio.gather(*(event.wait() for event in started.values())), 60
            )
        except TimeoutError:
            pytest.fail(
                f"Chats still blocked behind other turns: {[cid for cid, event in started.items() if not event.is_set()]}"
            )
        assert all(not task.done() for task in tasks)
    finally:
        release.set()
        results = await asyncio.wait_for(asyncio.gather(*tasks), 60)

    for chat_id, workspace_id, events in zip(chat_ids, workspace_ids, results, strict=True):
        _assert_completed(events)
        assert manager.lifecycle_snapshot(chat_id).state == ChatAgentState.IDLE
        history = await manager.message_store.read_ui_history(
            workspace_id=workspace_id, chat_id=chat_id
        )
        transcript = str(history)
        assert f"started-{chat_id}" in transcript
        assert f"finished-{chat_id}" in transcript
        assert all(f"finished-{other}" not in transcript for other in chat_ids if other != chat_id)


async def test_slow_tools_do_not_block_other_chats_or_stop_and_retry(
    admission_manager: SessionManager,  # noqa: F811 - shared fixture compatibility export
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = admission_manager
    chat_ids = ["slow-0", "slow-1", "quick"]
    await _seed_chats(seeded, tmp_path, chat_ids, ["tools-workspace"] * 3)
    entered = {chat_id: asyncio.Event() for chat_id in chat_ids[:2]}
    release = asyncio.Event()
    tools = FunctionToolset()

    @tools.tool_plain
    async def wait_for_release(chat_id: str) -> str:
        entered[chat_id].set()
        await release.wait()
        return f"tool-finished-{chat_id}"

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.builder.build_runtime_default_mcp_capabilities",
        lambda **kwargs: [("controlled-tool", tools, None)],
    )

    async def respond(messages, info):
        prompt = _latest_prompt(messages)
        returned = any(isinstance(part, ToolReturnPart) for part in messages[-1].parts)
        if prompt.startswith("slow-") and not returned:
            yield {
                0: DeltaToolCall(name="wait_for_release", json_args=json.dumps({"chat_id": prompt}))
            }
        else:
            yield f"answer-{prompt}"

    _use_model(manager, monkeypatch, respond)
    tasks = [asyncio.create_task(_run(manager, chat_id, chat_id)) for chat_id in chat_ids[:2]]
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in entered.values())), 5)
        quick = await asyncio.wait_for(_run(manager, "quick", "quick"), 5)
        _assert_completed(quick)
        assert all(not task.done() for task in tasks)

        assert await manager.request_stop("slow-0") is True
        _assert_completed(await asyncio.wait_for(tasks[0], 5))
        retry = await asyncio.wait_for(_run(manager, "slow-0", "retry"), 5)
        _assert_completed(retry)
        assert manager.lifecycle_snapshot("slow-0").state == ChatAgentState.IDLE
        assert not tasks[1].done()
    finally:
        release.set()
        results = await asyncio.wait_for(asyncio.gather(*tasks), 10)

    _assert_completed(results[1])
    history = await manager.message_store.read_ui_history(
        workspace_id="tools-workspace", chat_id="slow-0"
    )
    assert "answer-retry" in str(history)
    assert "answer-quick" not in str(history)


async def test_same_chat_still_serializes_turns_while_another_chat_progresses(
    admission_manager: SessionManager,  # noqa: F811 - shared fixture compatibility export
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = admission_manager
    await _seed_chats(seeded, tmp_path, ["ordered", "independent"], ["ordered-ws"] * 2)
    first_entered, second_submitted, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    received: dict[str, list] = {}

    async def respond(messages, info):
        prompt = _latest_prompt(messages)
        received[prompt] = list(messages)
        if prompt == "first":
            first_entered.set()
            yield "first-partial "
            await release.wait()
        yield f"finished-{prompt}"

    _use_model(manager, monkeypatch, respond)

    async def second_turn():
        second_submitted.set()
        return await _run(manager, "ordered", "second")

    tasks = [asyncio.create_task(_run(manager, "ordered", "first"))]
    try:
        await asyncio.wait_for(first_entered.wait(), 5)
        tasks.append(asyncio.create_task(second_turn()))
        await asyncio.wait_for(second_submitted.wait(), 5)
        _assert_completed(await asyncio.wait_for(_run(manager, "independent", "other"), 5))
        assert set(received) == {"first", "other"}
        assert not tasks[1].done()
    finally:
        release.set()
        results = await asyncio.wait_for(asyncio.gather(*tasks), 10)

    for events in results:
        _assert_completed(events)
    assert "finished-first" in " ".join(assistant_texts(received["second"]))
    assert manager.lifecycle_snapshot("ordered").state == ChatAgentState.IDLE
