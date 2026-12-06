"""Context-policy marker helpers for MCP tool results."""

from __future__ import annotations

import ast
import json
import string
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

CONTEXT_POLICY_INCLUDE = "include"
CONTEXT_POLICY_EXCLUDE = "exclude"
VALID_CONTEXT_POLICIES = frozenset({CONTEXT_POLICY_INCLUDE, CONTEXT_POLICY_EXCLUDE})

# Keep the marker key stable for backwards compatibility with in-flight payloads.
CONTEXT_POLICY_MARKER_KEY = "__artifact_context_policy__"
CONTEXT_SUMMARY_MARKER_KEY = "__mcp_context_summary__"
CONTEXT_PAYLOAD_MARKER_KEY = "__mcp_context_payload__"

# Structured artifact metadata — injected by ArtifactServer CRUD helpers,
# read by the gateway to avoid heuristic sniffing of tool results.
ARTIFACT_META_MARKER_KEY = "__artifact_meta__"


def _parse_mapping_like(payload: Any) -> tuple[dict[str, Any] | None, bool]:
    """Parse payload into dict when possible.

    Returns:
        tuple: (parsed_dict_or_none, is_string_input)
    """
    if isinstance(payload, dict):
        return payload, False

    if not isinstance(payload, str):
        return None, False

    raw = payload.strip()
    if not raw:
        return None, True

    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed, True
        return None, True
    except json.JSONDecodeError:
        try:
            parsed = ast.literal_eval(raw)
            if isinstance(parsed, dict):
                return parsed, True
            return None, True
        except (SyntaxError, ValueError) as exc:
            if CONTEXT_POLICY_MARKER_KEY in raw:
                logger.warning(
                    "mcp_context_marker_parse_failed",
                    error=str(exc),
                    payload_preview=raw[:200],
                )
            return None, True


def parse_context_policy(value: str | None) -> str | None:
    """Normalize a context policy string."""
    if value not in VALID_CONTEXT_POLICIES:
        return None
    return value


def default_context_policy(tool_name: str) -> str:
    """Default policy for MCP tools."""
    del tool_name
    return CONTEXT_POLICY_INCLUDE


def resolve_context_policy(
    *,
    tool_name: str,
    include_in_context: bool | None = None,
    context_policy: str | None = None,
) -> str:
    """Resolve final policy from explicit flag/policy/default."""
    if include_in_context is not None:
        return CONTEXT_POLICY_INCLUDE if include_in_context else CONTEXT_POLICY_EXCLUDE

    parsed = parse_context_policy(context_policy)
    if parsed is not None:
        return parsed

    return default_context_policy(tool_name)


def context_policy_includes(policy: str | None) -> bool:
    """Return True if a policy includes full context."""
    return parse_context_policy(policy) == CONTEXT_POLICY_INCLUDE


def default_context_summary(tool_name: str) -> str:
    """Default summary text persisted for excluded tools."""
    return f"Called tool {tool_name or 'tool'}"


def render_context_summary(
    *,
    tool_name: str,
    result: Any,
    template: str | None = None,
) -> str:
    """Render summary for excluded tool calls.

    Placeholder support:
    - ``{tool_name}`` always available
    - dict-like results: top-level keys
    - non-dict results: ``{result}``
    """
    fallback = default_context_summary(tool_name)
    if not template:
        return fallback

    values: dict[str, Any] = {
        "tool_name": tool_name,
        "result": result,
    }
    if isinstance(result, dict):
        for key, value in result.items():
            if isinstance(key, str):
                values.setdefault(key, value)

    fmt = string.Formatter()
    try:
        for _, field_name, _, _ in fmt.parse(template):
            if field_name and field_name not in values:
                return fallback
        rendered = template.format_map(values)
        return rendered if rendered else fallback
    except Exception:
        return fallback


def attach_context_markers(
    result: Any,
    *,
    context_policy: str,
    context_summary: str | None = None,
) -> Any:
    """Attach internal context markers to tool results.

    - include policy with no summary leaves result unchanged
    - exclude policy attaches policy marker
    - summary is attached only for excluded tools
    - non-dict payloads are wrapped when marker transport is needed
    """
    policy = parse_context_policy(context_policy)
    if policy is None:
        return result

    summary = context_summary if isinstance(context_summary, str) and context_summary.strip() else None
    if policy != CONTEXT_POLICY_EXCLUDE:
        summary = None

    if policy == CONTEXT_POLICY_INCLUDE and summary is None:
        return result

    if isinstance(result, dict):
        out = dict(result)
        out[CONTEXT_POLICY_MARKER_KEY] = policy
        if summary is not None:
            out[CONTEXT_SUMMARY_MARKER_KEY] = summary
        return out

    wrapped: dict[str, Any] = {
        CONTEXT_PAYLOAD_MARKER_KEY: result,
        CONTEXT_POLICY_MARKER_KEY: policy,
    }
    if summary is not None:
        wrapped[CONTEXT_SUMMARY_MARKER_KEY] = summary
    return wrapped


def extract_context_markers(result: Any) -> tuple[Any, str | None, str | None]:
    """Extract and strip internal context markers from a tool result payload.

    Returns:
        tuple: (clean_result, context_policy_or_none, context_summary_or_none)

    Note: ``__artifact_meta__`` is preserved in ``clean_result`` — it is a
    *data* key that the gateway reads, not a disposable transport marker.
    """
    parsed, came_from_string = _parse_mapping_like(result)
    if not parsed:
        return result, None, None

    marker_value = parsed.get(CONTEXT_POLICY_MARKER_KEY)
    marker_policy = parse_context_policy(marker_value if isinstance(marker_value, str) else None)
    marker_summary_value = parsed.get(CONTEXT_SUMMARY_MARKER_KEY)
    marker_summary = marker_summary_value if isinstance(marker_summary_value, str) else None

    has_marker_payload = CONTEXT_PAYLOAD_MARKER_KEY in parsed
    if marker_policy is None and marker_summary is None and not has_marker_payload:
        return result, None, None

    if has_marker_payload:
        clean: Any = parsed.get(CONTEXT_PAYLOAD_MARKER_KEY)
    else:
        clean = dict(parsed)
        clean.pop(CONTEXT_POLICY_MARKER_KEY, None)
        clean.pop(CONTEXT_SUMMARY_MARKER_KEY, None)

    if came_from_string and not isinstance(clean, str):
        try:
            return json.dumps(clean), marker_policy, marker_summary
        except (TypeError, ValueError):
            return str(clean), marker_policy, marker_summary

    return clean, marker_policy, marker_summary


def extract_artifact_meta(result: Any) -> dict[str, Any] | None:
    """Extract structured ``__artifact_meta__`` from a tool result.

    Returns the meta dict if present, ``None`` otherwise.  This is meant
    to be called by the gateway *after* ``extract_context_markers()`` so
    that the clean result still contains the key.
    """
    parsed, _ = _parse_mapping_like(result)
    if not parsed:
        return None
    meta = parsed.get(ARTIFACT_META_MARKER_KEY)
    if isinstance(meta, dict):
        return meta
    return None


def strip_artifact_meta(result: Any) -> Any:
    """Strip ``__artifact_meta__`` from a result before sending to the client.

    The gateway should call this before emitting the tool-result SSE event
    so that internal framework keys never reach the web-client.
    """
    parsed, came_from_string = _parse_mapping_like(result)
    if not parsed or ARTIFACT_META_MARKER_KEY not in parsed:
        return result
    clean = dict(parsed)
    clean.pop(ARTIFACT_META_MARKER_KEY, None)
    if came_from_string:
        try:
            return json.dumps(clean)
        except (TypeError, ValueError):
            return str(clean)
    return clean


def strip_context_markers(result: Any) -> Any:
    """Strip internal context markers and return only clean payload."""
    clean, _, _ = extract_context_markers(result)
    return clean


def strip_all_internal_markers(result: Any) -> Any:
    """Strip all internal framework markers (context + artifact meta)."""
    clean = strip_context_markers(result)
    return strip_artifact_meta(clean)


def attach_context_policy_marker(result: Any, *, context_policy: str) -> Any:
    """Compatibility wrapper for legacy imports."""
    return attach_context_markers(result, context_policy=context_policy, context_summary=None)


def extract_context_policy_marker(result: Any) -> tuple[Any, str | None]:
    """Compatibility wrapper for legacy imports."""
    clean, policy, _ = extract_context_markers(result)
    return clean, policy


def strip_context_policy_marker(result: Any) -> Any:
    """Compatibility wrapper for legacy imports."""
    return strip_context_markers(result)


__all__ = [
    "CONTEXT_POLICY_MARKER_KEY",
    "CONTEXT_SUMMARY_MARKER_KEY",
    "CONTEXT_PAYLOAD_MARKER_KEY",
    "ARTIFACT_META_MARKER_KEY",
    "CONTEXT_POLICY_INCLUDE",
    "CONTEXT_POLICY_EXCLUDE",
    "VALID_CONTEXT_POLICIES",
    "parse_context_policy",
    "default_context_policy",
    "resolve_context_policy",
    "context_policy_includes",
    "default_context_summary",
    "render_context_summary",
    "attach_context_markers",
    "extract_context_markers",
    "extract_artifact_meta",
    "strip_artifact_meta",
    "strip_context_markers",
    "strip_all_internal_markers",
    "attach_context_policy_marker",
    "extract_context_policy_marker",
    "strip_context_policy_marker",
]
