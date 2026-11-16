"""RegistryEvictionSaga — evict chat agents in reaction to lifecycle facts.

Subscribes to ``ChatLifecycleTransition`` events and, when a chat reaches
``STALE``, evicts it from the registry. This moves eviction from the polling
``_sweep_stale`` loop to being event-driven: the saga reacts to the same
transition the lifecycle already emits.

Idempotent: a replayed transition for an already-evicted chat is a no-op. Safe
to run *alongside* the existing sweep during the bridge — eviction is guarded so
the two cannot double-evict.
"""

from __future__ import annotations

from typing import Any, Protocol

import structlog

from local_runtime.chatlifecycle.schema import ChatLifecycleTransition
from local_runtime.chatlifecycle.states import ChatLifecycleState

logger = structlog.get_logger(__name__)


class EvictableRegistry(Protocol):
    def get(self, chat_id: str) -> Any | None: ...
    async def close(self, chat_id: str) -> None: ...


class RegistryEvictionSaga:
    """Evicts a chat agent when its lifecycle reaches STALE."""

    def __init__(self, registry: EvictableRegistry) -> None:
        self._registry = registry
        self._evicted: set[str] = set()

    async def on_transition(self, event: ChatLifecycleTransition) -> None:
        if event.to_state is not ChatLifecycleState.STALE:
            return
        chat_id = event.chat_id
        if chat_id in self._evicted:
            return  # already evicted (replayed transition / sweep race)
        if self._registry.get(chat_id) is None:
            self._evicted.add(chat_id)
            return  # already gone (e.g. the sweep beat us) — no double-evict
        self._evicted.add(chat_id)
        logger.debug("Evicting stale chat via lifecycle event", chat_id=chat_id)
        await self._registry.close(chat_id)
