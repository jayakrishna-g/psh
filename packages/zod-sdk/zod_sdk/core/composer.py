"""Shared composer preference helpers aligned with the web client UX."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from pydantic import BaseModel, Field


class ComposerPreferences(BaseModel):
    """Shared runtime composer preferences: the chat's model and extra tools."""

    llm_id: str | None = None
    extra_tool_server_ids: list[str] = Field(default_factory=list)


def normalize_optional_identifier(value: Any) -> str | None:
    """Return a trimmed non-empty identifier or ``None``."""
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def normalize_identifier_list(values: list[str] | None | tuple[str, ...] | Any) -> list[str]:
    """Return a de-duplicated ordered list of identifiers."""
    deduped: list[str] = []
    seen: set[str] = set()
    if not isinstance(values, (list, tuple)):
        return deduped

    for raw in values:
        normalized = normalize_optional_identifier(raw)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        deduped.append(normalized)
    return deduped


def normalize_composer_preferences(
    prefs: ComposerPreferences | Mapping[str, Any] | None,
) -> ComposerPreferences:
    """Normalize preferences with the same rules used by the web client."""
    if isinstance(prefs, ComposerPreferences):
        raw = prefs.model_dump(mode="python")
    elif isinstance(prefs, Mapping):
        raw = dict(prefs)
    else:
        raw = {}

    return ComposerPreferences(
        llm_id=normalize_optional_identifier(raw.get("llm_id")),
        extra_tool_server_ids=normalize_identifier_list(raw.get("extra_tool_server_ids")),
    )
