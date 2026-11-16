"""ChatAgentRegistry — LRU cap, suspend, close, idle sweep, STALE eviction.

The registry caches one ``ChatAgent`` per active chat. Heavy resources are
held by ``ChatAgent``; ``suspend`` releases them while leaving the chat
revivable on the next turn. Idle past ``idle_ttl`` → SUSPENDED. Idle past
``stale_ttl`` → STALE → evicted from the registry.
"""

from __future__ import annotations

import time
from typing import Any

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.chat.registry import ChatAgentRegistry


class _FakeChatAgent:
    """Minimal stand-in for ChatAgent that tracks suspend/close calls."""

    def __init__(self, chat_id: str, *, state: ChatAgentState = ChatAgentState.READY) -> None:
        self.chat_id = chat_id
        self.suspended = 0
        self.closed = 0
        self.state = state
        self.last_active = time.monotonic()
        self._is_running = False

    @property
    def is_running(self) -> bool:
        return self._is_running

    async def suspend(self) -> None:
        self.suspended += 1
        self.state = ChatAgentState.SUSPENDED

    async def mark_stale(self) -> None:
        self.state = ChatAgentState.STALE

    async def close(self) -> None:
        self.closed += 1
        self.state = ChatAgentState.CLOSED


@pytest.mark.asyncio
async def test_get_or_create_caches_instance() -> None:
    registry = ChatAgentRegistry()
    sentinel = _FakeChatAgent("chat1")

    async def factory() -> Any:
        return sentinel

    a = await registry.get_or_create("chat1", factory)
    b = await registry.get_or_create("chat1", factory)
    assert a is b is sentinel


@pytest.mark.asyncio
async def test_cap_enforcement_suspends_oldest() -> None:
    registry = ChatAgentRegistry(max_active=2)
    agents = [_FakeChatAgent(f"chat{i}") for i in range(3)]

    for agent in agents:
        async def factory(a=agent) -> Any:
            return a
        await registry.get_or_create(agent.chat_id, factory)

    assert agents[0].suspended == 1
    assert agents[1].suspended == 0
    assert agents[2].suspended == 0


@pytest.mark.asyncio
async def test_close_evicts_and_tears_down() -> None:
    registry = ChatAgentRegistry()
    agent = _FakeChatAgent("chat1")
    await registry.get_or_create("chat1", lambda: _coro(agent))
    await registry.close("chat1")
    assert agent.closed == 1
    assert registry.active_chat_ids() == []


@pytest.mark.asyncio
async def test_close_all_tears_down_every_chat() -> None:
    registry = ChatAgentRegistry()
    agents = [_FakeChatAgent(f"chat{i}") for i in range(3)]
    for agent in agents:
        await registry.get_or_create(agent.chat_id, lambda a=agent: _coro(a))
    await registry.close_all()
    assert all(a.closed == 1 for a in agents)
    assert registry.active_chat_ids() == []


@pytest.mark.asyncio
async def test_idle_sweep_suspends_stale_chats() -> None:
    registry = ChatAgentRegistry(idle_ttl_seconds=0.0)
    agent = _FakeChatAgent("chat1")
    await registry.get_or_create("chat1", lambda: _coro(agent))
    agent.last_active -= 10.0
    await registry._sweep_idle()  # noqa: SLF001
    assert agent.suspended == 1


@pytest.mark.asyncio
async def test_stale_sweep_evicts_long_idle() -> None:
    registry = ChatAgentRegistry(stale_ttl_seconds=0.0)
    agent = _FakeChatAgent("chat1", state=ChatAgentState.SUSPENDED)
    await registry.get_or_create("chat1", lambda: _coro(agent))
    agent.last_active -= 100.0
    await registry._sweep_stale()  # noqa: SLF001
    assert agent.closed == 1
    assert registry.active_chat_ids() == []


@pytest.mark.asyncio
async def test_running_agent_is_not_evicted_by_cap() -> None:
    registry = ChatAgentRegistry(max_active=1)
    busy = _FakeChatAgent("busy")
    busy._is_running = True
    await registry.get_or_create("busy", lambda: _coro(busy))

    idle = _FakeChatAgent("idle")
    await registry.get_or_create("idle", lambda: _coro(idle))

    # The running busy agent should not be the one suspended.
    assert busy.suspended == 0


@pytest.mark.asyncio
async def test_cap_skips_agents_still_initializing() -> None:
    registry = ChatAgentRegistry(max_active=1)
    warming = _FakeChatAgent("warming", state=ChatAgentState.INITIALIZED)
    await registry.get_or_create("warming", lambda: _coro(warming))

    ready = _FakeChatAgent("ready")
    await registry.get_or_create("ready", lambda: _coro(ready))

    assert warming.suspended == 0
    assert ready.suspended == 0


async def _coro(value: Any) -> Any:
    return value
