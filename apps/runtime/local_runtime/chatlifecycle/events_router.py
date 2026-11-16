"""ChatLifecycle domain event router.

Structured logging of every lifecycle transition. Replaces the module-global
``chatlifecycle_bus``'s ``_log_chatlifecycle_transition`` subscriber; bound onto
the shared ``RuntimeEventApp`` at the composition root via ``include_router``.
"""

from __future__ import annotations

import structlog

from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleTransition,
)
from local_runtime.event_bus.router import EventRouter

logger = structlog.get_logger(__name__)

chatlifecycle_events = EventRouter(domain=CHATLIFECYCLE_DOMAIN)


@chatlifecycle_events.on(ChatLifecycleTransition)
async def log_chatlifecycle_transition(event: ChatLifecycleTransition) -> None:
    logger.debug(
        "ChatLifecycle transition",
        chat_id=event.chat_id,
        lifecycle_event=event.event.value,
        from_state=event.from_state.value,
        to_state=event.to_state.value,
        sequence=event.sequence,
    )
