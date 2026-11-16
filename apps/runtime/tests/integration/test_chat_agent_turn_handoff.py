"""A new prompt waits for the previous ChatAgent turn to stop and save.

The real builder, lifecycle, streaming pipeline and history store are exercised.
External services are substituted; stop and persistence use controlled delays.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.chat.sessions import SessionManager
from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.schema import CHATLIFECYCLE_DOMAIN
from local_runtime.llm.presets import provider_preset_catalog_json
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.schemas.storage import PersistedTurn, TurnPersistenceInput
from pydantic_ai.messages import ModelMessage
from pydantic_ai.models.function import AgentInfo

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import assistant_texts, user_prompts
from tests.integration.test_parallel_chat_admission import (  # noqa: F401 (fixture)
    _assert_completed,
    _latest_prompt,
    _seed_chats,
    _use_model,
    admission_manager,
)

pytestmark = [pytest.mark.concurrency, pytest.mark.lifecycle, pytest.mark.persistence]


class _ObservedLock(asyncio.Lock):
    """An ordinary turn lock with a signal when another turn queues on it."""

    def __init__(self) -> None:
        super().__init__()
        self.waiting = asyncio.Event()

    async def acquire(self) -> bool:
        if self.locked():
            self.waiting.set()
        return await super().acquire()


@pytest.mark.parametrize("changed_inputs", [False, True], ids=["warm-agent", "changed-inputs"])
@pytest.mark.parametrize(
    ("previous", "parked_state"),
    [
        ("completed", ChatAgentState.PERSISTING),
        ("stopped", ChatAgentState.STOPPED),
        ("stopped", ChatAgentState.PERSISTING),
        ("save_failed", ChatAgentState.PERSISTING),
    ],
    ids=["saving", "stopping", "saving-stop", "save-failure"],
)
async def test_new_prompt_waits_for_stop_and_save_before_checking_or_rebuilding(
    admission_manager: SessionManager,  # noqa: F811
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    previous: str,
    parked_state: ChatAgentState,
    changed_inputs: bool,
) -> None:
    manager = admission_manager
    chat_id, workspace_id = "handoff-chat", "handoff-workspace"
    await _seed_chats(seeded, tmp_path, [chat_id], [workspace_id])
    seen: list[list[ModelMessage]] = []
    monkeypatch.setattr(
        "local_runtime.llm.registry_base.Marketplacer.get_llm_provider_presets",
        AsyncMock(return_value=provider_preset_catalog_json()),
    )

    async def respond(messages: list[ModelMessage], info: AgentInfo) -> AsyncIterator[str]:
        seen.append(list(messages))
        prompt = _latest_prompt(messages)
        yield f"answer to {prompt}"
        if prompt == "first" and previous == "stopped":
            await asyncio.Event().wait()

    _use_model(manager, monkeypatch, respond)
    agent = await manager._get_or_build_agent(chat_id)
    lock = _ObservedLock()
    monkeypatch.setattr(agent, "_turn_lock", lock)
    controller = agent._lifecycle_controller
    parked, finish, streamed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    prepares: list[ChatAgentState] = []
    subscription = manager._runtime_events.bus.subscribe_sync(
        lambda event: prepares.append(event.from_state)
        if event.event == ChatLifecycleEvent.PREPARE_REQUESTED else None,
        domain=CHATLIFECYCLE_DOMAIN,
        scope=chat_id,
    )

    async def pause() -> None:
        assert agent.state == parked_state
        parked.set()
        await finish.wait()

    if parked_state == ChatAgentState.STOPPED:
        original_transition = controller.stop_ready_to_persist

        async def paused_stop() -> None:
            await pause()
            await original_transition()

        monkeypatch.setattr(controller, "stop_ready_to_persist", paused_stop)
    else:
        writer = "_write_error_turn" if previous == "stopped" else "_write_completed_turn"
        original_write = getattr(agent._turn_persistence, writer)

        async def paused_write(turn: TurnPersistenceInput) -> PersistedTurn:
            if not parked.is_set():
                await pause()
                if previous == "save_failed":
                    raise OSError("injected history write failure")
            return await original_write(turn)

        monkeypatch.setattr(agent._turn_persistence, writer, paused_write)

    async def run(prompt: str) -> list[dict]:
        events = []
        async for event in agent.run_turn(prompt=prompt):
            events.append(event)
            if prompt == "first" and event.get("type") == "text_delta":
                streamed.set()
        return events

    first = asyncio.create_task(run("first"))
    second: asyncio.Task[list[dict]] | None = None
    waiter: asyncio.Task[bool] | None = None
    try:
        if previous == "stopped":
            await asyncio.wait_for(streamed.wait(), 10)
            assert await agent.request_stop() is True
        await asyncio.wait_for(parked.wait(), 10)
        built_agent = agent._agent
        assert built_agent is not None

        if changed_inputs:
            # Change durable preferences without an invalidation hint. The
            # queued prompt must check them only after the preceding save.
            await manager.chat_repository.update_chat(
                chat_id,
                composer_preferences=ComposerPreferences(llm_id="test-model", mode="edit"),
            )

        second = asyncio.create_task(run("next"))
        waiter = asyncio.create_task(lock.waiting.wait())
        done, _ = await asyncio.wait({second, waiter}, timeout=10, return_when=asyncio.FIRST_COMPLETED)
        assert waiter in done and not second.done(), (
            "The next prompt must queue behind the preceding stop/save, "
            f"instead of rebuilding or failing early: {second!r}"
        )
        assert agent.state == parked_state
        assert agent._agent is built_agent
        assert prepares == [ChatAgentState.UNBUILT]
        assert len(seen) == 1

        finish.set()
        results = await asyncio.wait_for(asyncio.gather(first, second, return_exceptions=True), 15)
        if previous == "save_failed":
            assert isinstance(results[0], OSError)
            assert str(results[0]) == "injected history write failure"
        else:
            assert isinstance(results[0], list), results[0]
            _assert_completed(results[0])
        assert isinstance(results[1], list), results[1]
        _assert_completed(results[1])
        assert agent.state == ChatAgentState.IDLE
        assert len(seen) == 2
        assert user_prompts(seen[-1])[-1] == "next"
        if previous != "save_failed":
            assert "answer to first" in assistant_texts(seen[-1])

        # An unchanged warm agent survives stopping/saving. Changed stored
        # inputs rebuild exactly once, from IDLE after the previous turn.
        assert prepares == [ChatAgentState.UNBUILT] + ([ChatAgentState.IDLE] if changed_inputs else [])
        assert (agent._agent is built_agent) is (not changed_inputs)
        assert agent._harness_mode == ("edit" if changed_inputs else "dangerous-edit")
        history = await manager.message_store.read_ui_history(workspace_id=workspace_id, chat_id=chat_id)
        assert "answer to next" in str(history)
    finally:
        finish.set()
        tasks = [first, *([second] if second is not None else []), *([waiter] if waiter is not None else [])]
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        manager._runtime_events.bus.dispose(subscription)
