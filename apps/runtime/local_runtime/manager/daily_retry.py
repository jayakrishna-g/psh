"""Persistent summary retry policy, independent of segment publication receipts."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from local_runtime.composer import normalize_composer_preferences
from local_runtime.persistence.files.confined_read import ConfinedFile
from local_runtime.persistence.files.file_layout import segment_path

if TYPE_CHECKING:
    from local_runtime.manager.daily import _DailyPlan
    from local_runtime.persistence.sql.models import ChatSegmentModel


def summary_model_revision(metadata: dict[str, Any]) -> str:
    preferences = normalize_composer_preferences(metadata.get("composer_preferences"))
    selection = json.dumps([preferences.llm_id, preferences.incognito])
    return hashlib.sha256(selection.encode()).hexdigest()


def summary_source_stamp(
    root: Path, workspace_id: str, chat_id: str, segments: Sequence[ChatSegmentModel],
) -> str:
    identities = []
    for segment in segments:
        path = segment_path(root, workspace_id, chat_id, int(segment.seq))
        try:
            info = ConfinedFile(root, path.relative_to(root)).stat()
            identity = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        except FileNotFoundError:
            identity = None
        identities.append((int(segment.seq), bool(segment.is_active), identity))
    return hashlib.sha256(json.dumps(identities).encode()).hexdigest()


def deferred_summary_retry(
    state: dict[str, Any], *, model_revision: str, source_stamp: str, timezone: str, now: datetime,
) -> dict[str, str] | None:
    if state.get("status") != "retry" or state.get("model_revision") != model_revision:
        return None
    if state.get("timezone") != timezone:
        return None
    try:
        retry_at = datetime.fromisoformat(state["retry_at"])
    except (KeyError, TypeError, ValueError):
        return None
    if retry_at.tzinfo is None or now >= retry_at:
        return None
    # Only confined file identities are checked; a failed attempt must not
    # reread whole transcripts on each scheduler tick.
    if state.get("source_stamp") != source_stamp:
        return None
    return {"status": "deferred", "reason": "summary_backoff", "retry_at": state["retry_at"]}


def summary_retry_receipt(plan: _DailyPlan, *, now: datetime) -> dict[str, Any]:
    previous = plan.retry_state
    same_attempt = (previous.get("source_stamp") == plan.source_stamp
                    and previous.get("model_revision") == plan.model_revision
                    and previous.get("timezone") == plan.request.timezone)
    count = previous.get("attempts", 0) if same_attempt else 0
    attempts = max(0, count if isinstance(count, int) else 0) + 1
    delay = timedelta(minutes=min(60, 5 * 2 ** min(attempts - 1, 4)))
    return {
        "status": "retry", "day": plan.request.day.isoformat(), "owner": plan.request.user_id,
        "timezone": plan.request.timezone,
        "source_stamp": plan.source_stamp, "model_revision": plan.model_revision, "attempts": attempts,
        "failed_at": now.astimezone(UTC).isoformat(), "retry_at": (now + delay).astimezone(UTC).isoformat(),
    }
