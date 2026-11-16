"""Wire events a turn emits about context size and compaction."""

from __future__ import annotations

import time
from typing import Any


def new_compaction_event_id(reason: str) -> str:
    return f"compaction-{reason}-{int(time.time() * 1000)}"


def compaction_started_event(
    *,
    compaction_id: str,
    reason: str,
    message: str,
    context_window: int | None,
    context_tokens_estimate: int | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "compaction_started",
        "compaction_id": compaction_id,
        "reason": reason,
        "message": message,
        "context_window": context_window,
    }
    if context_tokens_estimate is not None:
        payload["context_tokens_estimate"] = context_tokens_estimate
    return payload


def compaction_event(
    *,
    summary_text: str | None,
    tokens_summarized: int,
    new_seq: int | None,
    context_info: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "type": "compaction",
        "summary": summary_text,
        "tokens_summarized": tokens_summarized,
        "segment_seq": new_seq,
        "context_tokens_estimate": (context_info or {}).get("tokens"),
        "context_window": (context_info or {}).get("context_window"),
    }


def compaction_finished_event(
    *,
    compaction_id: str,
    reason: str,
    status: str,
    context_window: int | None,
    new_seq: int | None = None,
    context_info: dict[str, Any] | None = None,
    message: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "compaction_finished",
        "compaction_id": compaction_id,
        "reason": reason,
        "status": status,
        "segment_seq": new_seq,
        "context_tokens_estimate": (context_info or {}).get("tokens"),
        "context_window": (context_info or {}).get("context_window", context_window),
    }
    if message:
        payload["message"] = message
    return payload


def context_usage_event(
    *,
    tokens: int,
    context_window: int | None,
    fraction: float | None,
    source: str,
    llm_id: str | None,
    harness_mode: str | None,
    compact_threshold: float | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "context_usage",
        "context_tokens_estimate": max(0, int(tokens)),
        "context_window": context_window,
        "source": source,
        "llm_id": llm_id,
        "harness_mode": harness_mode,
    }
    if fraction is not None:
        payload["context_fraction"] = float(fraction)
    if compact_threshold is not None:
        payload["compact_threshold"] = float(compact_threshold)
        payload["will_compact"] = bool(
            fraction is not None and fraction >= compact_threshold
        )
    return payload
