"""Pydantic models for lifecycle events, snapshots, and future typegen."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

from local_runtime.chatlifecycle.events import (
    ChatLifecycleEvent,
)
from local_runtime.chatlifecycle.states import (
    ChatLifecycleState,
)
from local_runtime.schemas.events import RuntimeEvent

CHATLIFECYCLE_EVENT_TYPE = "chatlifecycle"
CHATLIFECYCLE_DOMAIN = "chatlifecycle"


class ChatLifecycleTransition(RuntimeEvent):
    """Published after every successful ChatLifecycle transition."""

    type: Literal["chatlifecycle"] = CHATLIFECYCLE_EVENT_TYPE
    domain: Literal["chatlifecycle"] = CHATLIFECYCLE_DOMAIN
    chat_id: str
    scope_key: str
    event: ChatLifecycleEvent
    from_state: ChatLifecycleState
    to_state: ChatLifecycleState


class ChatLifecycleSnapshot(BaseModel):
    """Latest known lifecycle state for a chat."""

    chat_id: str
    state: ChatLifecycleState
    last_event: ChatLifecycleEvent | None = None
    previous_state: ChatLifecycleState | None = None
    sequence: int = 0
    updated_at: str
