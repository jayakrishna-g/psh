"""1B.4 — RegistryEvictionSaga: STALE lifecycle fact drives eviction."""

from __future__ import annotations

import pytest
from local_runtime.chat.eviction_saga import RegistryEvictionSaga
from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.schema import ChatLifecycleTransition
from local_runtime.chatlifecycle.states import ChatLifecycleState


class FakeRegistry:
    def __init__(self, chat_ids: list[str]) -> None:
        self._agents = {cid: object() for cid in chat_ids}
        self.closed: list[str] = []

    def get(self, chat_id: str):
        return self._agents.get(chat_id)

    async def close(self, chat_id: str) -> None:
        self.closed.append(chat_id)
        self._agents.pop(chat_id, None)


def _transition(chat_id: str, to_state: ChatLifecycleState) -> ChatLifecycleTransition:
    return ChatLifecycleTransition(
        chat_id=chat_id,
        scope_key=chat_id,
        event=ChatLifecycleEvent.STALE_TIMEOUT_ELAPSED,
        from_state=ChatLifecycleState.SUSPENDED,
        to_state=to_state,
    )


@pytest.mark.asyncio
async def test_stale_transition_evicts() -> None:
    reg = FakeRegistry(["chat1"])
    saga = RegistryEvictionSaga(reg)
    await saga.on_transition(_transition("chat1", ChatLifecycleState.STALE))
    assert reg.closed == ["chat1"]


@pytest.mark.asyncio
async def test_non_stale_transition_ignored() -> None:
    reg = FakeRegistry(["chat1"])
    saga = RegistryEvictionSaga(reg)
    await saga.on_transition(_transition("chat1", ChatLifecycleState.SUSPENDED))
    assert reg.closed == []


@pytest.mark.asyncio
async def test_eviction_idempotent_on_replay() -> None:
    reg = FakeRegistry(["chat1"])
    saga = RegistryEvictionSaga(reg)
    await saga.on_transition(_transition("chat1", ChatLifecycleState.STALE))
    await saga.on_transition(_transition("chat1", ChatLifecycleState.STALE))
    assert reg.closed == ["chat1"]  # evicted exactly once


@pytest.mark.asyncio
async def test_saga_and_sweep_do_not_double_evict() -> None:
    # The sweep already removed the chat before the saga sees the fact.
    reg = FakeRegistry([])  # chat1 already gone
    saga = RegistryEvictionSaga(reg)
    await saga.on_transition(_transition("chat1", ChatLifecycleState.STALE))
    assert reg.closed == []  # no double close


@pytest.mark.asyncio
async def test_only_the_named_chat_is_evicted() -> None:
    reg = FakeRegistry(["chat1", "chat2"])
    saga = RegistryEvictionSaga(reg)
    await saga.on_transition(_transition("chat1", ChatLifecycleState.STALE))
    assert reg.closed == ["chat1"]
    assert reg.get("chat2") is not None
