"""Push generated chat titles to connected runtime clients."""

from __future__ import annotations

from typing import Annotated

from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.ports import SocketEmitter
from local_runtime.event_bus.providers import get_socket_emitter
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.chat_title_events import CHAT_TITLE_DOMAIN, ChatTitleGenerated

chat_title_events = EventRouter(domain=CHAT_TITLE_DOMAIN)


@chat_title_events.on(ChatTitleGenerated)
async def on_chat_title_generated(
    event: ChatTitleGenerated,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    # Every client: a chat's title shows in sidebars and lists, not only in
    # windows that have the chat open.
    await emit_socket.broadcast(
        "chat_title_updated",
        {
            "workspace_id": event.workspace_id,
            "chat_id": event.chat_id,
            "title": event.title,
        },
    )
