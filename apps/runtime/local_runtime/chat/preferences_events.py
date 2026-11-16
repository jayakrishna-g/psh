"""Publish persisted composer changes and project them to Runtime clients."""

from __future__ import annotations

from typing import Annotated

from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.ports import SocketEmitter
from local_runtime.event_bus.providers import get_socket_emitter
from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.chat_preferences_events import (
    CHAT_PREFERENCES_DOMAIN,
    ChatPreferencesUpdated,
)
from local_runtime.schemas.common import ComposerPreferences

chat_preferences_events = EventRouter(domain=CHAT_PREFERENCES_DOMAIN)


class ChatPreferencesPublisher(DomainPublisher):
    def updated(self, *, workspace_id: str, chat_id: str, preferences: ComposerPreferences) -> None:
        self._emit(
            ChatPreferencesUpdated(
                scope_key=chat_id,
                workspace_id=workspace_id,
                chat_id=chat_id,
                composer_preferences=preferences,
            )
        )


@chat_preferences_events.on(ChatPreferencesUpdated)
async def on_chat_preferences_updated(
    event: ChatPreferencesUpdated,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        "chat_preferences_updated",
        {
            "workspace_id": event.workspace_id,
            "chat_id": event.chat_id,
            "composer_preferences": event.composer_preferences.model_dump(mode="json"),
        },
    )
