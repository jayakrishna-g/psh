"""Shared persistence helpers for streaming chat completions."""

from __future__ import annotations

import ast
import json
from dataclasses import dataclass
from typing import Any

from cairnly_sdk.mcp.tool_context import (
    context_policy_includes,
    default_context_summary,
    extract_artifact_meta,
    extract_context_markers,
    resolve_context_policy,
)


def as_mapping(value: Any) -> dict[str, Any] | None:
    """Best-effort parse to a top-level mapping."""
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return None
    try:
        parsed = json.loads(value)
        return parsed if isinstance(parsed, dict) else None
    except (json.JSONDecodeError, TypeError):
        try:
            parsed = ast.literal_eval(value)
            return parsed if isinstance(parsed, dict) else None
        except (SyntaxError, ValueError):
            return None


def is_context_included(tool_name: str, context_policy: str | None = None) -> bool:
    """Return whether full args/results should remain in model context."""
    policy = resolve_context_policy(tool_name=tool_name, context_policy=context_policy)
    return context_policy_includes(policy)


def _clean_summary(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value
    return None


@dataclass(frozen=True)
class ResolvedToolContext:
    """Normalized context-policy view for one tool result."""

    tool_name: str
    clean_result: Any
    extracted_policy: str | None
    extracted_summary: str | None
    context_policy: str
    context_summary: str | None
    include_in_context: bool

    def args_for_context(self, args: str | None) -> str:
        if not self.include_in_context:
            return "{}"
        return args or ""

    def result_for_context(self) -> Any:
        if self.include_in_context:
            return self.clean_result

        summary = _clean_summary(self.context_summary)
        if summary is not None:
            return summary

        if isinstance(self.clean_result, str):
            raw = self.clean_result.strip()
            if raw and not raw.startswith("{") and not raw.startswith("["):
                return self.clean_result

        return default_context_summary(self.tool_name)


def resolve_tool_context(
    *,
    tool_name: str,
    raw_result: Any,
    context_policy: str | None = None,
    context_summary: str | None = None,
) -> ResolvedToolContext:
    """Resolve all context-policy fields for one tool result."""
    clean_result, extracted_policy, extracted_summary = extract_context_markers(raw_result)
    resolved_policy = resolve_context_policy(
        tool_name=tool_name,
        context_policy=context_policy or extracted_policy,
    )
    include_in_context = context_policy_includes(resolved_policy)
    resolved_summary = _clean_summary(context_summary) or _clean_summary(extracted_summary)
    return ResolvedToolContext(
        tool_name=tool_name,
        clean_result=clean_result,
        extracted_policy=extracted_policy,
        extracted_summary=extracted_summary,
        context_policy=resolved_policy,
        context_summary=resolved_summary,
        include_in_context=include_in_context,
    )


def slim_result(
    *,
    tool_name: str,
    raw_result: Any,
    context_policy: str | None = None,
    context_summary: str | None = None,
) -> Any:
    """Return a context-safe tool result payload for persistence/history replay."""
    resolved = resolve_tool_context(
        tool_name=tool_name,
        raw_result=raw_result,
        context_policy=context_policy,
        context_summary=context_summary,
    )
    return resolved.result_for_context()


def _serialize_result(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)


def build_artifact_persistence_meta(
    *,
    tool_name: str,
    raw_result: Any,
) -> dict[str, Any] | None:
    """Build persisted artifact metadata for tool-call parts when available."""
    clean_result, _, _ = extract_context_markers(raw_result)
    meta = extract_artifact_meta(clean_result)
    if meta is None:
        return None

    action = meta.get("action")
    if action not in {"create", "update", "edit", "execute"}:
        return None

    try:
        version = int(meta.get("version", 1))
    except (TypeError, ValueError):
        version = 1

    previous_version = meta.get("previous_version")
    try:
        previous_version_value = int(previous_version) if previous_version is not None else None
    except (TypeError, ValueError):
        previous_version_value = None

    artifact_id = meta.get("artifact_id")
    if not isinstance(artifact_id, str) or not artifact_id:
        return None

    return {
        "artifact_id": artifact_id,
        "action": action,
        "version": version,
        "previous_version": previous_version_value,
        "title": str(meta.get("title", "Untitled")),
        "artifact_type": str(meta.get("artifact_type", "doc")),
        "viewer": meta.get("viewer"),
        "tool_name": tool_name,
    }


@dataclass
class PersistedCompletion:
    """Streaming data collector used before persisting a committed assistant message."""

    content: str
    tool_calls: list[dict[str, Any]]
    reasoning: list[dict[str, Any]]
    text_chunks: list[dict[str, Any]]
    service_name: str | None
    model_name: str | None
    message_metadata: dict[str, Any]
    usage: dict[str, Any] | None
    finish_reason: str = "stop"
    terminal_sent: bool = False
    worker_died: bool = False


def new_persisted_completion(model_name: str) -> PersistedCompletion:
    """Create a new persistence accumulator."""
    return PersistedCompletion(
        content="",
        tool_calls=[],
        reasoning=[],
        text_chunks=[],
        service_name=None,
        model_name=model_name,
        message_metadata={},
        usage=None,
    )


def merge_text_chunks(chunks: list[dict[str, Any]]) -> str:
    """Merge text chunks into one final assistant string."""
    return "".join(
        chunk.get("content", "")
        for chunk in chunks
        if chunk.get("type") == "text_delta"
    )


def collect_persistence_data(
    persisted: PersistedCompletion,
    data: dict[str, Any],
    event_order: int,
) -> None:
    """Collect streaming worker event data for later message persistence."""
    event_type = data.get("event_type")
    event_data = data.get("data", {})

    if data.get("service_name"):
        persisted.service_name = data.get("service_name")
    elif data.get("selected_service"):
        persisted.service_name = data.get("selected_service")

    if event_type == "reasoning_delta":
        persisted.reasoning.append({"content": event_data.get("content", ""), "order": event_order})
    elif event_type == "tool_call_start":
        persisted.tool_calls.append(
            {
                "id": event_data.get("tool_call_id"),
                "name": event_data.get("tool_name", "unknown"),
                "args": "",
                "state": "pending",
                "result": None,
                "order": event_order,
            }
        )
    elif event_type == "tool_call_delta" and persisted.tool_calls:
        args_delta = event_data.get("args_delta", "")
        current_args = persisted.tool_calls[-1].get("args", "")
        persisted.tool_calls[-1]["args"] = f"{current_args}{args_delta}"
    elif event_type == "tool_result":
        tool_call_id = event_data.get("tool_call_id")
        raw_result = event_data.get("result")
        mcp_app = event_data.get("mcp_app")
        for tool_call in persisted.tool_calls:
            if tool_call.get("id") == tool_call_id:
                tool_name = tool_call.get("name", "")
                context = resolve_tool_context(tool_name=tool_name, raw_result=raw_result)
                tool_call["state"] = "completed"
                tool_call["result"] = context.clean_result
                tool_call["context_policy"] = context.context_policy
                if context.context_summary:
                    tool_call["context_summary"] = context.context_summary
                tool_call["result_order"] = event_order
                if event_data.get("shell_id"):
                    tool_call["shell_id"] = event_data["shell_id"]
                if mcp_app is not None:
                    # Persist MCP-App discovery info so resumed sessions can
                    # re-open the sandbox panel without a fresh tool call.
                    tool_call["mcp_app"] = mcp_app
                break
    elif event_type == "text_delta":
        chunk = event_data.get("content", "")
        if chunk:
            persisted.text_chunks.append({"content": chunk, "type": "text_delta", "order": event_order})
    elif event_type == "completed":
        persisted.finish_reason = str(event_data.get("finish_reason", "stop") or "stop")
        content = event_data.get("content")
        if isinstance(content, str):
            persisted.content = content
        metadata = event_data.get("message_metadata")
        if isinstance(metadata, dict):
            persisted.message_metadata = {
                **persisted.message_metadata,
                **{key: value for key, value in metadata.items() if value is not None},
            }
        usage = event_data.get("usage")
        if isinstance(usage, dict):
            persisted.usage = usage
        model_name = event_data.get("model_name")
        if isinstance(model_name, str) and model_name:
            persisted.model_name = model_name


def build_message_content_parts(
    *,
    tool_calls: list[dict[str, Any]] | None = None,
    reasoning: list[dict[str, Any]] | None = None,
    text_chunks: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Build ordered persisted content parts from collected stream fragments."""
    all_parts: list[dict[str, Any]] = []

    if reasoning:
        for entry in reasoning:
            all_parts.append(
                {
                    "type": "reasoning",
                    "text": entry.get("content", ""),
                    "order": entry.get("order", 0),
                }
            )

    if tool_calls:
        for call in tool_calls:
            tool_name = call.get("name", "")
            context = resolve_tool_context(
                tool_name=tool_name,
                raw_result=call.get("result"),
                context_policy=call.get("context_policy"),
                context_summary=call.get("context_summary"),
            )
            tool_call_part: dict[str, Any] = {
                "type": "tool-call",
                "toolCallId": call.get("id", ""),
                "toolName": tool_name,
                "args": context.args_for_context(call.get("args", "")),
                "state": call.get("state"),
                "order": call.get("order", 0),
                "context_policy": context.context_policy,
            }
            if context.context_summary:
                tool_call_part["context_summary"] = context.context_summary
            artifact_meta = build_artifact_persistence_meta(
                tool_name=tool_name,
                raw_result=context.clean_result,
            )
            if artifact_meta:
                tool_call_part["artifact_meta"] = artifact_meta
            all_parts.append(tool_call_part)

            if call.get("result") is not None:
                tool_result_part: dict[str, Any] = {
                    "type": "tool-result",
                    "toolCallId": call.get("id", ""),
                    "result": _serialize_result(context.result_for_context()),
                    "order": call.get("result_order", call.get("order", 0) + 0.5),
                }
                mcp_app = call.get("mcp_app")
                if call.get("shell_id"):
                    tool_result_part["shell_id"] = call["shell_id"]
                if isinstance(mcp_app, dict) and mcp_app:
                    tool_result_part["mcp_app"] = mcp_app
                all_parts.append(tool_result_part)

    if text_chunks:
        for chunk in text_chunks:
            all_parts.append(
                {
                    "type": "text",
                    "text": chunk.get("content", ""),
                    "order": chunk.get("order", 0),
                }
            )

    content_parts = sorted(all_parts, key=lambda entry: entry.get("order", 0))
    merged_parts: list[dict[str, Any]] = []
    for part in content_parts:
        part_type = part.get("type")
        if merged_parts and part_type in {"reasoning", "text"} and merged_parts[-1].get("type") == part_type:
            merged_parts[-1]["text"] += part.get("text", "")
            continue
        merged_parts.append(part)
    return merged_parts
