"""Telling the runtime's own notices apart from what the user wrote."""

from __future__ import annotations

from xml.etree import ElementTree as ET


def is_time_notice(content: object) -> bool:
    """A runtime-context block that only says what time it is.

    The first prompt of a loaded history carries one (the system prompt has
    no date); tests about other prompts and notes leave it out.
    """
    if not isinstance(content, str) or not content.startswith("<runtime_context"):
        return False
    try:
        root = ET.fromstring(content)
    except ET.ParseError:
        return False
    return len(root) > 0 and all(element.get("event") == "current_time" for element in root)
