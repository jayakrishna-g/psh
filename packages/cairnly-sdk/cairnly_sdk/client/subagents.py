"""Accumulate delegated activity for authoritative reconnect snapshots."""

from __future__ import annotations

import time
from typing import Any

KINDS = {
    "task_started",
    "task_completed",
    "task_error",
    "task_aborted",
    "task_status",
    "request_started",
    "request_rollback",
    "text_delta",
    "thinking_delta",
    "tool_call_start",
    "tool_call_args_delta",
    "tool_result",
    # The live-only "foreground" countdown is not part of a snapshot.
    "handed_off",
}
ACTIVE_STATUSES = {"running", "waiting_for_connection", "retrying", "compacting", "awaiting_parent"}


def _js_length(text: str) -> int:
    # Checkpoint offsets also cross into JavaScript clients on reconnect.
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def _js_prefix(text: str, length: int) -> str:
    return text.encode("utf-16-le", errors="surrogatepass")[: length * 2].decode(
        "utf-16-le", errors="surrogatepass"
    )


def _clear_retry(task: dict[str, Any]) -> None:
    task.pop("retryAttempt", None)
    task.pop("maxRetries", None)


def apply_subagent_event(tasks: dict[str, dict[str, Any]], event: dict[str, Any]) -> None:
    """Mirror ``applySubAgentEventToTasks`` in cairnly-runtime-bindings/sub-agent."""
    task_id, kind = event.get("task_id"), event.get("kind")
    if not isinstance(task_id, str) or not task_id or kind not in KINDS:
        return
    now = time.time() * 1000
    task = tasks.setdefault(
        task_id,
        {
            "taskId": task_id,
            "parentToolCallId": event.get("parent_tool_call_id"),
            "depth": event.get("depth") or 1,
            "subagentType": event.get("subagent_type") or "general-purpose",
            "description": event.get("description") or "",
            "status": "running",
            "text": "",
            "thinking": "",
            "toolCalls": [],
            "startedAt": now,
        },
    )
    if kind == "task_started":
        task.update(
            status="running",
            description=event.get("description") or task["description"],
            subagentType=event.get("subagent_type") or task["subagentType"],
        )
        if event.get("parent_tool_call_id") is not None:
            task["parentToolCallId"] = event["parent_tool_call_id"]
    elif kind in {"task_completed", "task_error", "task_aborted"}:
        task.update(
            status={
                "task_completed": "completed",
                "task_error": "error",
                "task_aborted": "aborted",
            }[kind],
            completedAt=now,
        )
        _clear_retry(task)
        for field in ("output", "error"):
            if event.get(field) is not None:
                task[field] = event[field]
    elif kind == "handed_off":
        task["handedOff"] = True
    elif kind == "task_status" and event.get("status") in ACTIVE_STATUSES:
        task["status"] = event["status"]
        _clear_retry(task)
        for key, field in (("retryAttempt", "retry_attempt"), ("maxRetries", "max_retries")):
            if isinstance(event.get(field), int):
                task[key] = event[field]
    elif kind == "request_started":
        task.update(
            status="running",
            requestTextLength=_js_length(task["text"]),
            requestThinkingLength=_js_length(task["thinking"]),
        )
        _clear_retry(task)
    elif kind == "request_rollback":
        task.update(
            text=_js_prefix(task["text"], task.get("requestTextLength", 0)),
            thinking=_js_prefix(task["thinking"], task.get("requestThinkingLength", 0)),
            status="retrying",
        )
        _clear_retry(task)
    elif kind in {"text_delta", "thinking_delta"}:
        field = "text" if kind == "text_delta" else "thinking"
        task[field] += event.get("text") or ""
    elif kind.startswith("tool_"):
        call_id = event.get("tool_call_id")
        if not call_id:
            return
        call = next((c for c in task["toolCalls"] if c["toolCallId"] == call_id), None)
        if call is None:
            call = {
                "toolCallId": call_id,
                "name": event.get("tool_name") or "",
                "args": "",
                "state": "started",
            }
            task["toolCalls"].append(call)
        if kind == "tool_call_start":
            call.update(
                args=event.get("args") or call["args"], name=event.get("tool_name") or call["name"]
            )
        elif kind == "tool_call_args_delta":
            call["args"] += event.get("args") or ""
        elif kind == "tool_result":
            call.update(
                result=event.get("result") or "",
                isError=bool(event.get("is_error")),
                state="error" if event.get("is_error") else "completed",
            )
