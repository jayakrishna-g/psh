"""Shared queued/steered idle admission before ordinary FIFO claiming."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import structlog
from local_runtime.manager.context import is_manager_chat_id

if TYPE_CHECKING:
    from local_runtime.runtime.socket_server import RuntimeSocketIOServer

logger = structlog.get_logger(__name__)


def _hand_to_scheduled_run(chat_id: str) -> bool:
    """Whether a task update in this chat is a scheduled run's next turn.

    A run is not over while its chat still watches the background work its
    turn started: the update that work sends is the run's, so the scheduler
    runs it (``SchedulerService.wake``) rather than the chat starting a turn
    the run would never see.
    """
    from local_runtime.scheduled_tasks.agent_tools import installed_service

    scheduler = installed_service()
    if scheduler is None or not scheduler.is_running_in(chat_id):
        return False
    scheduler.wake(chat_id)
    return True


async def start_steered_prompt(server: RuntimeSocketIOServer, sid: str, chat_id: str) -> bool | None:
    # Cancellation during close still runs the prompt's finally block.
    # Shutdown holds admission permanently, so waiting here would deadlock
    # close while it joins that same prompt task.
    if server._closing:
        return False
    manager = server.manager
    if manager is not None and manager.holding_new_turns:
        await manager.wait_for_new_turns()
    if manager is not None and is_manager_chat_id(chat_id):
        try:
            owner, _ = await manager.store.get_chat_ownership(chat_id)
            await manager.manager_thread.require_enabled(owner)
        except (KeyError, PermissionError):
            return False
        if await server._idle_chat_workspace(
            manager, chat_id, sid="" if sid == "manager-feedback" else sid, allow_manager=True,
        ) is None:
            return False
    if manager is not None and not server._closing and not is_manager_chat_id(chat_id):
        lock = server._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            workspace_id = await server._idle_chat_workspace(manager, chat_id, sid=sid)
            if workspace_id is None:
                return False
            from local_runtime.chat.steering import reconcile_persisted_steering

            if await reconcile_persisted_steering(
                manager.steering_queue, manager.message_store, workspace_id=workspace_id, chat_id=chat_id,
            ):
                await server._emit_steering_queue_updated(chat_id)
            pending_steering = await manager.steering_queue.rows(chat_id)
            if chat_id in server._held_queues and not any(
                row.payload.get("steering_source") == "system" for row in pending_steering
            ):
                # Messages the user steered before a Stop wait with the
                # queue; a task update still wakes the chat and carries them.
                pending_steering = []
            if pending_steering and _hand_to_scheduled_run(chat_id):
                # The scheduler runs it as the run's next turn; a prompt
                # the user queued here still starts below.
                pending_steering = []
            if pending_steering:
                from local_runtime.chat.steering import steering_wakeup

                prompt, event = steering_wakeup(pending_steering)
                await server._start_runtime_event_turn(sid, chat_id, prompt, event)
                return True
    return None
