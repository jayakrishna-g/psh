"""Select chat execution from runtime-owned, persisted harness preferences."""

from __future__ import annotations

import asyncio
from functools import partial
from typing import TYPE_CHECKING, Any

import structlog

from local_runtime.acp.chat import AcpChatAgent
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.preferences_events import ChatPreferencesPublisher
from local_runtime.composer import normalize_composer_preferences

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager

logger = structlog.get_logger(__name__)


async def get_or_build_chat_agent(manager: SessionManager, chat_id: str) -> ChatAgent:
    existing = manager.chat_agents.get(chat_id)
    try:
        chat = await manager.store.get_chat_by_id(chat_id)
    except KeyError:
        # An agent registered for a chat the store does not hold (as embedders
        # and tests do) is used as it is; without one there is nothing to build.
        if existing is not None:
            return existing
        raise
    preferences = normalize_composer_preferences(chat.metadata.get("composer_preferences"))
    if existing is not None and existing.harness_id != preferences.harness_id:
        if existing.is_running:
            raise ValueError("Wait for this turn to finish before changing harness")
        await manager.chat_agents.close(chat_id)

    async def factory() -> ChatAgent:
        services = manager._chat_services(
            recovery_store=manager.recovery_store,
            bot_interactions=manager.bot_interactions,
            recovery_owner=manager.recovery_owner,
            recovery_wait=manager.wait_for_model_connection,
            non_interactive=manager.settings.non_interactive,
            desktop_mcp=(manager.global_mcp.desktop if manager.global_mcp is not None else None),
            task_listener=manager.task_listener,
            steering_queue=manager.steering_queue,
            task_change=manager.notify_task_change,
            manager_service=manager.manager_thread,
            compaction_focus=partial(manager._goal_compaction_focus, chat_id),
            goal_running=lambda: chat_id in manager._armed_goals,
            # An external agent's own mode change is saved and shown in the composer.
            preferences_publisher=ChatPreferencesPublisher(manager._runtime_events),
        )
        native = manager.harnesses.chat_agent_class(preferences.harness_id)
        if native is not None:
            return native(
                chat_id=chat_id,
                services=services,
                harness_id=preferences.harness_id,
                harnesses=manager.harnesses,
            )
        if preferences.harness_id != "cairnly":
            return AcpChatAgent(
                chat_id=chat_id,
                services=services,
                harness_id=preferences.harness_id,
                harnesses=manager.harnesses,
                tool_bridge=manager.harnesses.tool_bridge,
            )
        return ChatAgent(chat_id=chat_id, services=services)

    return await manager.chat_agents.get_or_create(chat_id, factory)


def warm_external_chat_soon(manager: SessionManager, chat_id: str) -> None:
    """Start an external agent's chat while the user types: its process, its session.

    Opening a chat means a prompt is probably seconds away; the first turn
    would otherwise wait for the agent to start (a second or two). Like the
    workspace warm-up for Cairnly chats, it never blocks or fails the caller: the
    turn builds under the same lock and reports any error itself.
    """
    if manager.holding_new_turns:
        return

    async def warm() -> None:
        try:
            agent = await get_or_build_chat_agent(manager, chat_id)
            await agent._ensure_built()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.debug("external_chat_warm_failed", chat_id=chat_id, error=str(error))

    task = asyncio.create_task(warm(), name=f"warm-external-chat:{chat_id}")
    manager._warm_tasks.add(task)
    task.add_done_callback(manager._warm_tasks.discard)


def warm_chat_soon(manager: SessionManager, chat: Any, workspace_id: str) -> None:
    """Opening a chat: warm a Cairnly chat's workspace MCP, or an external chat's agent."""
    preferences = normalize_composer_preferences(chat.metadata.get("composer_preferences"))
    if preferences.harness_id == "cairnly":
        manager.warm_workspace_soon(workspace_id)
    else:
        warm_external_chat_soon(manager, chat.chat_id)
