"""Bounded, successful display-tool messages shared by Manager's client surfaces."""

from __future__ import annotations

import json
from typing import Any, Literal

MAX_USER_MESSAGE_CHARS = 12_000


def user_message_from_result(value: object) -> str | None:
    if isinstance(value, str):
        if len(value) > 160_000:
            return None
        try:
            value = json.loads(value)
        except ValueError:
            return None
    if not isinstance(value, dict) or value.get("kind") != "manager_user_message":
        return None
    message = value.get("message")
    return message if (isinstance(message, str) and message.strip()
                       and len(message) <= MAX_USER_MESSAGE_CHARS) else None


def user_message_urgency(value: object) -> Literal["needs_you", "fyi"]:
    """``needs_you`` or ``fyi`` for a successful display-tool result."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return "fyi"
    return "needs_you" if isinstance(value, dict) and value.get("urgency") == "needs_you" else "fyi"


def visible_reply_text(parts: list[dict[str, Any]], fallback: str | None) -> str | None:
    results = {part.get("toolCallId") or part.get("id"): part for part in parts
               if part.get("type") in {"tool-result", "tool_result"}}
    messages = []
    for part in parts:
        if (part.get("type") not in {"tool-call", "tool_call"}
                or (part.get("name") or part.get("toolName")) != "show_user_message"
                or part.get("state", "completed") != "completed"):
            continue
        result = results.get(part.get("toolCallId") or part.get("id"), part)
        if any(item.get("isError") or item.get("is_error") for item in (part, result)):
            continue
        message = user_message_from_result(result.get("output") or result.get("result") or result.get("content"))
        if message is not None:
            messages.append(message)
    return "\n\n".join(messages) if messages else fallback
