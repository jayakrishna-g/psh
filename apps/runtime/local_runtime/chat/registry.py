"""ChatAgentRegistry — LRU + idle-sweep + STALE eviction for ``ChatAgent``s.

Bounds the number of simultaneously warm chats so the user's machine isn't
swamped by dozens of pydantic-ai Agents. When the cap is hit the
least-recently-active chat is suspended (its ``ChatAgent`` stays cached for
fast revival on the next turn). When a chat's idle time exceeds the longer
``stale_ttl``, it transitions ``SUSPENDED → STALE`` and is dropped from the
registry; the next request rebuilds from scratch.
"""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable

import structlog

from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.runtime.periodic import PeriodicTask

logger = structlog.get_logger(__name__)

DEFAULT_MAX_ACTIVE = 8
# 30 min idle → SUSPENDED. A suspend drops the built agent, so the next prompt
# pays a full rebuild; at 5 minutes that hit anyone who read a long answer
# before replying. Suspending is purely a memory measure now: tokens resolve
# per request (no stale credential outlives a turn) and every turn re-checks
# the signed-in user among the agent's inputs (ChatAgent._check_inputs).
# The LRU cap still bounds how many stay warm.
DEFAULT_IDLE_TTL_SECONDS = 1800.0
DEFAULT_STALE_TTL_SECONDS = 24 * 3600.0  # 24 h idle → STALE


class ChatAgentRegistry:
    """LRU registry with idle-sweep suspend + long-idle stale eviction."""

    def __init__(
        self,
        *,
        max_active: int = DEFAULT_MAX_ACTIVE,
        idle_ttl_seconds: float = DEFAULT_IDLE_TTL_SECONDS,
        stale_ttl_seconds: float = DEFAULT_STALE_TTL_SECONDS,
    ) -> None:
        self._max_active = max_active
        self._idle_ttl = idle_ttl_seconds
        self._stale_ttl = stale_ttl_seconds
        self._agents: OrderedDict[str, ChatAgent] = OrderedDict()
        self._lock = asyncio.Lock()
        self._sweep: PeriodicTask | None = None

    async def get_or_create(
        self,
        chat_id: str,
        factory: Callable[[], Awaitable[ChatAgent]],
    ) -> ChatAgent:
        async with self._lock:
            existing = self._agents.get(chat_id)
            if existing is not None:
                self._agents.move_to_end(chat_id)
                return existing

            agent = await factory()
            self._agents[chat_id] = agent

        await self._enforce_cap(protected_chat_id=chat_id)
        return agent

    def get(self, chat_id: str) -> ChatAgent | None:
        return self._agents.get(chat_id)

    async def _enforce_cap(self, *, protected_chat_id: str) -> None:
        while True:
            async with self._lock:
                if len(self._agents) <= self._max_active:
                    return
                suspendable = [
                    (cid, agent)
                    for cid, agent in self._agents.items()
                    # The caller is about to use the newly created agent.
                    # Never return it already suspended when older agents
                    # are busy or still initializing.
                    if cid != protected_chat_id and not agent.is_running
                    and agent.state == ChatAgentState.READY
                ]
                if not suspendable:
                    return  # everyone is busy or still warming up
                oldest_id, oldest_agent = suspendable[0]
                self._agents.move_to_end(oldest_id)
            await oldest_agent.suspend()
            return

    async def close(self, chat_id: str) -> None:
        async with self._lock:
            agent = self._agents.pop(chat_id, None)
        if agent is not None:
            await agent.close()

    async def close_all(self) -> None:
        async with self._lock:
            agents = list(self._agents.values())
            self._agents.clear()
        for agent in agents:
            await agent.close()

    def active_chat_ids(self) -> list[str]:
        return list(self._agents.keys())

    # ── idle sweep ───────────────────────────────────────────────────────

    async def start_idle_sweep(self, interval_seconds: float = 60.0) -> None:
        # Recreate when not running so a caller-supplied interval is honored
        # (matches the pre-PeriodicTask behavior); a live sweep is left as-is.
        if self._sweep is None or not self._sweep.is_running:
            self._sweep = PeriodicTask(
                name="chat-agent-idle-sweep",
                interval_seconds=interval_seconds,
                tick=self._sweep_tick,
            )
        self._sweep.start()

    async def stop_idle_sweep(self) -> None:
        if self._sweep is not None:
            await self._sweep.stop()

    async def _sweep_tick(self) -> None:
        await self._sweep_idle()
        await self._sweep_stale()

    async def _sweep_idle(self) -> None:
        cutoff = time.monotonic() - self._idle_ttl
        async with self._lock:
            idle_agents = [
                agent
                for agent in self._agents.values()
                if agent.last_active < cutoff
                and not agent.is_running
                and agent.state == ChatAgentState.READY
            ]
        for agent in idle_agents:
            logger.debug("Suspending idle chat", chat_id=agent.chat_id)
            await agent.suspend()

    async def _sweep_stale(self) -> None:
        cutoff = time.monotonic() - self._stale_ttl
        to_drop: list[str] = []
        async with self._lock:
            for chat_id, agent in self._agents.items():
                if (
                    agent.last_active < cutoff
                    and agent.state == ChatAgentState.SUSPENDED
                ):
                    to_drop.append(chat_id)
        for chat_id in to_drop:
            async with self._lock:
                agent = self._agents.pop(chat_id, None)
            if agent is None:
                continue
            try:
                await agent.mark_stale()
                await agent.close()
            except Exception:
                logger.warning(
                    "Failed to evict stale chat agent",
                    chat_id=chat_id,
                    exc_info=True,
                )
            else:
                logger.info("Evicted stale chat agent", chat_id=chat_id)
