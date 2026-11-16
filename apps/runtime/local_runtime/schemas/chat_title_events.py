"""Typed chat title runtime events."""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.events import RuntimeEvent

CHAT_TITLE_DOMAIN = "chat_title"


class ChatTitleGenerated(RuntimeEvent):
    """Published after a generated title replaced a chat's placeholder title."""

    type: Literal["chat_title.generated"] = "chat_title.generated"
    domain: Literal["chat_title"] = "chat_title"
    workspace_id: str
    chat_id: str
    title: str
