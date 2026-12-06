"""Local-runtime composer preferences — decoupled from the legacy SDK shape.

The pure-agent runtime needs only two things from the composer:

* ``mode`` — harness capability hint (edit / plan / dangerous-edit) that the
  runtime agent can use in the future to decide which tools to expose.
* ``llm_id`` — the registry LLM identifier that the gateway LLM proxy treats
  as ``model``.

The legacy ``selected_service`` concept lives in ``psh_sdk.core.composer``
and is consumed by the web-client + gateway-completions stack. The
local runtime deliberately does not import from there so the two worlds
can evolve independently.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from local_runtime.schemas.common import ComposerPreferences


def normalize_optional_identifier(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def normalize_thinking_level(value: Any) -> str | None:
    """Normalize a thinking/reasoning-effort level for the wire protocol.

    Accepts any non-empty string (case-insensitive, surrounding whitespace
    trimmed). The protocol is generic — vocabulary choices (low/high/max, etc.)
    are a UI concern, not a protocol constraint.
    """
    if not isinstance(value, str):
        return None
    normalized = value.strip().lower()
    return normalized or None


def _normalize_identifier_list(values: Any) -> list[str]:
    if not isinstance(values, (list, tuple)):
        return []
    deduped: list[str] = []
    seen: set[str] = set()
    for raw in values:
        normalized = normalize_optional_identifier(raw)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        deduped.append(normalized)
    return deduped


def _renamed_harness(harness_id: str | None) -> str:
    # Chats saved under the app's earlier names call the built-in harness
    # "zod" or "cairnly".
    return "psh" if harness_id in (None, "zod", "cairnly") else harness_id


def normalize_composer_preferences(
    prefs: ComposerPreferences | Mapping[str, Any] | None,
) -> ComposerPreferences:
    if isinstance(prefs, ComposerPreferences):
        raw = prefs.model_dump(mode="python")
    elif isinstance(prefs, Mapping):
        raw = dict(prefs)
    else:
        raw = {}
    llm_id = normalize_optional_identifier(raw.get("llm_id"))
    return ComposerPreferences(
        harness_id=_renamed_harness(normalize_optional_identifier(raw.get("harness_id"))),
        mode=normalize_optional_identifier(raw.get("mode")),
        llm_id=llm_id,
        incognito=raw.get("incognito") is True,
        # Strict `is True`: anything unrecognized leaves auto mode off, so a
        # malformed preference cannot silently start auto-approving.
        auto_mode=raw.get("auto_mode") is True,
        thinking_level=normalize_thinking_level(raw.get("thinking_level")),
        extra_tool_server_ids=_normalize_identifier_list(raw.get("extra_tool_server_ids")),
        disabled_mcp_server_ids=_normalize_identifier_list(raw.get("disabled_mcp_server_ids")),
        enabled_runtime_default_mcp_server_ids=_normalize_identifier_list(
            raw.get("enabled_runtime_default_mcp_server_ids")
        ),
        harness_options=_normalize_harness_options(raw.get("harness_options")),
    )


def _normalize_harness_options(value: Any) -> dict[str, str | bool]:
    if not isinstance(value, Mapping):
        return {}
    return {
        key: item
        for key, item in value.items()
        if isinstance(key, str)
        and 0 < len(key) <= 128
        and isinstance(item, (str, bool))
        and (not isinstance(item, str) or len(item) <= 256)
    }


def agent_build_key(
    prefs: ComposerPreferences | Mapping[str, Any] | None,
) -> tuple[Any, ...]:
    """The slice of composer preferences a built ChatAgent bakes in.

    Two preference values with the same key build the same agent, so a PATCH
    that only re-sends what the agent was built with (the composer re-saves on
    model-list loads, slash commands, sends) must not force a rebuild. Server
    lists compare as sets because the build only ever reads them as sets.
    Absent on purpose: ``extra_tool_server_ids`` (the build never reads it)
    and ``thinking_level`` (applied per run as model settings, so the warm
    agent adopts a new level without a rebuild).
    """
    normalized = normalize_composer_preferences(prefs)
    return (
        normalized.harness_id,
        normalized.mode,
        normalized.llm_id,
        normalized.incognito,
        normalized.auto_mode,
        frozenset(normalized.disabled_mcp_server_ids),
        frozenset(normalized.enabled_runtime_default_mcp_server_ids),
    )
