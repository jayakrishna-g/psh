"""Write-side command surface for ChatLifecycle transitions."""

from __future__ import annotations

from typing import TYPE_CHECKING

from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.states import ChatLifecycleState

if TYPE_CHECKING:
    from local_runtime.chatlifecycle.machine import ChatLifecycle


class ChatLifecycleController:
    """Intention-revealing transition API for ChatLifecycle callers."""

    def __init__(self, lifecycle: ChatLifecycle) -> None:
        self._lifecycle = lifecycle

    async def _transition(self, event: ChatLifecycleEvent) -> None:
        await self._lifecycle.transition(event)

    async def prepare_requested(self) -> None:
        await self._transition(ChatLifecycleEvent.PREPARE_REQUESTED)

    async def prepare_succeeded(self) -> None:
        await self._transition(ChatLifecycleEvent.PREPARE_SUCCEEDED)

    async def prepare_failed(self) -> None:
        await self._transition(ChatLifecycleEvent.PREPARE_FAILED)

    async def prepare_failed_if_preparing(self) -> bool:
        """Fire PREPARE_FAILED only if the chat is still PREPARING.

        The state check and the transition happen under the lifecycle lock in
        one step, so a cleanup that races another writer (a close, or an
        interrupted build's own queued reset) becomes a no-op instead of an
        invalid-event error. Returns whether the transition fired."""
        return await self._lifecycle.transition_if(
            ChatLifecycleEvent.PREPARE_FAILED,
            allowed_sources=(ChatLifecycleState.PREPARING,),
        )

    async def turn_started(self) -> None:
        await self._transition(ChatLifecycleEvent.TURN_STARTED)

    async def approval_requested(self) -> None:
        await self._transition(ChatLifecycleEvent.APPROVAL_REQUESTED)

    async def approval_resolved(self) -> None:
        await self._transition(ChatLifecycleEvent.APPROVAL_RESOLVED)

    async def turn_completed(self) -> None:
        await self._transition(ChatLifecycleEvent.TURN_COMPLETED)

    async def turn_failed(self) -> None:
        await self._transition(ChatLifecycleEvent.TURN_FAILED)

    async def stop_requested(self) -> None:
        await self._transition(ChatLifecycleEvent.STOP_REQUESTED)

    async def stop_ready_to_persist(self) -> None:
        await self._transition(ChatLifecycleEvent.STOP_READY_TO_PERSIST)

    async def persist_succeeded(self) -> None:
        await self._transition(ChatLifecycleEvent.PERSIST_SUCCEEDED)

    async def persist_failed(self) -> None:
        await self._transition(ChatLifecycleEvent.PERSIST_FAILED)

    async def error_recovered(self) -> None:
        await self._transition(ChatLifecycleEvent.ERROR_RECOVERED)

    async def suspend_requested(self) -> None:
        await self._transition(ChatLifecycleEvent.SUSPEND_REQUESTED)

    async def stale_timeout_elapsed(self) -> None:
        await self._transition(ChatLifecycleEvent.STALE_TIMEOUT_ELAPSED)

    async def close_requested(self) -> None:
        await self._transition(ChatLifecycleEvent.CLOSE_REQUESTED)

    async def fail_active_turn_persistence(self) -> None:
        """Move an active turn through failed persistence into ERROR."""
        await self.turn_failed()
        await self.persist_failed()

    async def fail_stopped_turn_persistence(self) -> None:
        """Move a stopped turn through failed persistence into ERROR."""
        await self.stop_ready_to_persist()
        await self.persist_failed()
