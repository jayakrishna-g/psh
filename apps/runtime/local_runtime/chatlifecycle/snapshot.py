"""Reader for the latest ChatLifecycle snapshot off the shared event bus.

Replaces the old singleton bus's ``latest_snapshot`` — reads the latest
``ChatLifecycleTransition`` for a chat from the shared ``RuntimeEventApp`` bus
(keyed by ``(CHATLIFECYCLE_DOMAIN, chat_id)``) and maps it to a snapshot.
"""

from __future__ import annotations

from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleSnapshot,
    ChatLifecycleTransition,
)
from local_runtime.event_bus.app import RuntimeEventApp


class ChatLifecycleSnapshotReader:
    def __init__(self, app: RuntimeEventApp) -> None:
        self._app = app

    def latest_snapshot(self, chat_id: str) -> ChatLifecycleSnapshot | None:
        event = self._app.bus.latest(CHATLIFECYCLE_DOMAIN, chat_id)
        if not isinstance(event, ChatLifecycleTransition):
            return None
        return ChatLifecycleSnapshot(
            chat_id=chat_id,
            state=event.to_state,
            last_event=event.event,
            previous_state=event.from_state,
            sequence=event.sequence,
            updated_at=event.timestamp.isoformat(),
        )
