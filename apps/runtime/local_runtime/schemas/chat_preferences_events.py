"""Canonical chat composer changes for connected Runtime clients."""

from __future__ import annotations

from typing import Literal

from local_runtime.schemas.common import ComposerPreferences
from local_runtime.schemas.events import RuntimeEvent

CHAT_PREFERENCES_DOMAIN = "chat_preferences"


class ChatPreferencesUpdated(RuntimeEvent):
    type: Literal["chat_preferences.updated"] = "chat_preferences.updated"
    domain: Literal["chat_preferences"] = "chat_preferences"
    workspace_id: str
    chat_id: str
    composer_preferences: ComposerPreferences
