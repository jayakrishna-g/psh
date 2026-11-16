"""How a turn reacts to errors and retry signals on the model stream."""

from __future__ import annotations

from enum import StrEnum
from typing import Any

from local_runtime.error_messages import error_body_type
from local_runtime.harness.capabilities.core.events import emit_stream_event
from local_runtime.llm.context_errors import is_context_overflow_error
from local_runtime.llm.retry_transport import (
    NON_RETRYABLE_LLM_ERROR_TYPES,
    LlmHttpRetryExhaustedEvent,
    LlmHttpRetryObserverEvent,
)


class ErrorAction(StrEnum):
    COMPACT = "compact"
    RETRY = "retry"
    TERMINAL = "terminal"


# 500 belongs here: llm-proxy now forwards a provider's own 500 instead of
# flattening it to 502, and a provider-side internal error is still worth one
# retry.
_TRANSIENT_STATUS_CODES = {408, 429, 500, 502, 503, 504}

# Gateway error types no amount of retrying can clear — shared with the
# transport-level policy so both retry layers agree.
_NON_RETRYABLE_ERROR_TYPES = NON_RETRYABLE_LLM_ERROR_TYPES

# Leaf exception class names (from the translator's ExceptionGroup unwrap) that
# indicate a dead/stale connection — worth one retry rather than failing the
# turn. Typical after a long WAITING_FOR_APPROVAL park: MCP transports and
# gateway keep-alives die idle and the resumed run trips over them.
_TRANSIENT_ERROR_TYPES = {
    "connecterror",
    "connecttimeout",
    "readtimeout",
    "writetimeout",
    "pooltimeout",
    "connectionreseterror",
    "brokenresourceerror",
    "closedresourceerror",
    "remoteprotocolerror",
}

_NON_REPLAYABLE_STREAM_EVENT_TYPES = {
    "text_delta",
    "reasoning_delta",
    "tool_call",
    "tool_call_args_delta",
    "tool_result",
    "usage",
}


def is_model_token_limit_error(error: str) -> bool:
    """Check whether Pydantic surfaced a provider length finish as an error."""
    normalized = error.lower()
    return (
        "model token limit" in normalized
        and "exceeded" in normalized
        and (
            "before any response was generated" in normalized
            or "while generating a tool call" in normalized
        )
    )


def classify_stream_error(wire_event: dict[str, Any]) -> ErrorAction:
    """Decide how to handle a stream error based on status code and body."""
    status = wire_event.get("status_code")
    body = wire_event.get("error_body")

    if is_context_overflow_error(body, status=status, error=str(wire_event.get("error") or "")):
        return ErrorAction.COMPACT

    if wire_event.get("finish_reason") == "length":
        return ErrorAction.COMPACT

    if error_body_type(body) in _NON_RETRYABLE_ERROR_TYPES:
        return ErrorAction.TERMINAL

    if isinstance(status, int) and status in _TRANSIENT_STATUS_CODES:
        return ErrorAction.RETRY

    error_str = str(wire_event.get("error", "")).lower()
    if is_model_token_limit_error(error_str):
        return ErrorAction.COMPACT

    if any(tok in error_str for tok in ("timeout", "timed out", "connection reset")):
        return ErrorAction.RETRY

    error_type = str(wire_event.get("error_type", "")).lower()
    if error_type in _TRANSIENT_ERROR_TYPES:
        return ErrorAction.RETRY

    return ErrorAction.TERMINAL


def stream_event_prevents_replay(wire_event: dict[str, Any]) -> bool:
    """Return whether replaying the model run could duplicate visible work."""

    event_type = wire_event.get("type")
    if event_type in _NON_REPLAYABLE_STREAM_EVENT_TYPES:
        return True
    return event_type == "status" and wire_event.get("status") == "running_local_tools"


def llm_retry_status_payload(event: LlmHttpRetryObserverEvent) -> dict[str, Any]:
    """Build the live-only status for provider backoff or exhaustion."""

    if isinstance(event, LlmHttpRetryExhaustedEvent):
        return {
            "status": "llm_retry_exhausted",
            "message": f"Unable to reach the model after {event.total_attempts} attempts.",
            "retry_attempt": event.max_retries,
            "max_retries": event.max_retries,
            "wait_seconds": 0.0,
        }

    return {
        "status": "llm_retrying",
        "message": (
            "Model temporarily unavailable — "
            f"retrying {event.retry_number}/{event.max_retries}…"
        ),
        "retry_attempt": event.retry_number,
        "max_retries": event.max_retries,
        "wait_seconds": round(event.wait_seconds, 3),
    }


async def emit_llm_retry_status(event: LlmHttpRetryObserverEvent) -> None:
    await emit_stream_event("status", llm_retry_status_payload(event))


def stopped_done(finish_reason: str) -> dict[str, Any]:
    """``done`` for a stopped turn, with the finish reason it was saved with.

    ``user_stopped`` when the user stopped it, ``interrupted`` when the app
    did. Saying so on the wire lets connected clients show the turn as stopped
    right away, without waiting for a history reload.
    """
    return {"type": "done", "finish_reason": finish_reason}
