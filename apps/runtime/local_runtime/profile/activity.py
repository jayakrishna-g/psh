"""Aggregate local runtime profile activity for the desktop profile page."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

import structlog

from local_runtime.composer import normalize_composer_preferences
from local_runtime.schemas.profile import (
    ProfileActivityResponse,
    ProfileActivityTotals,
    ProfileDailyUsage,
    ProfileTopModel,
)

logger = structlog.get_logger(__name__)

MAX_PROFILE_ACTIVITY_CHATS = 10_000


@dataclass
class _DailyBucket:
    total_tokens: int = 0
    turn_count: int = 0
    chat_ids: set[str] = field(default_factory=set)


def _coerce_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return max(0, value)
    if isinstance(value, float):
        return max(0, int(value))
    if isinstance(value, str) and value.strip():
        try:
            return max(0, int(float(value)))
        except ValueError:
            return 0
    return 0


def _usage_total(usage: Any) -> int:
    if not isinstance(usage, dict):
        return 0
    total = _coerce_int(usage.get("total_tokens") or usage.get("totalTokens"))
    if total:
        return total
    return _coerce_int(usage.get("input_tokens") or usage.get("inputTokens")) + _coerce_int(
        usage.get("output_tokens") or usage.get("outputTokens")
    )


def _parse_timestamp(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if not isinstance(value, str) or not value.strip():
        return None
    candidate = value.strip()
    if candidate.endswith("Z"):
        candidate = f"{candidate[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(candidate)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _model_for_chat(chat: Any) -> str | None:
    direct = getattr(chat, "model", None)
    if isinstance(direct, str) and direct.strip():
        return direct.strip()
    metadata = getattr(chat, "metadata", None)
    if not isinstance(metadata, dict):
        return None
    preferences = normalize_composer_preferences(metadata.get("composer_preferences"))
    llm_id = preferences.llm_id
    return llm_id.strip() if isinstance(llm_id, str) and llm_id.strip() else None


async def build_profile_activity(
    manager: Any,
    *,
    days: int = 365,
    today: date | None = None,
) -> ProfileActivityResponse:
    period_days = min(max(int(days or 365), 1), 730)
    to_date = today or datetime.now(UTC).date()
    from_date = to_date - timedelta(days=period_days - 1)
    generated_at = datetime.now(UTC).isoformat()

    buckets = {
        (from_date + timedelta(days=offset)): _DailyBucket()
        for offset in range(period_days)
    }

    try:
        workspaces = await manager.workspace_store.list()
    except Exception as exc:
        logger.warning("failed to list workspaces for profile activity", error=str(exc))
        workspaces = []

    total_chats = 0
    total_turns = 0
    total_tokens = 0
    model_chat_counts: Counter[str] = Counter()
    model_token_counts: Counter[str] = Counter()

    for workspace in workspaces:
        workspace_id = getattr(workspace, "id", None) or getattr(workspace, "workspace_id", None)
        if not isinstance(workspace_id, str) or not workspace_id:
            continue
        try:
            chats = await manager.chat_repository.list_chats(
                workspace_id=workspace_id,
                limit=MAX_PROFILE_ACTIVITY_CHATS,
            )
        except Exception as exc:
            logger.warning(
                "failed to list chats for profile activity",
                workspace_id=workspace_id,
                error=str(exc),
            )
            continue

        total_chats += len(chats)
        for chat in chats:
            chat_id = getattr(chat, "chat_id", None)
            if not isinstance(chat_id, str) or not chat_id:
                continue

            model = _model_for_chat(chat)
            if model is not None:
                model_chat_counts[model] += 1

            meta_total_tokens = 0
            meta_turns = 0
            try:
                meta = manager.chat_meta_store.load(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                )
            except Exception:
                meta = None
            if meta is not None:
                meta_total_tokens = _coerce_int(
                    getattr(getattr(meta, "cumulative_usage", None), "total_tokens", 0)
                )
                meta_turns = _coerce_int(getattr(meta, "turn_count", 0))

            line_total_tokens = 0
            line_turns = 0
            try:
                lines = await manager.message_store.read_ui_history(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                )
            except Exception as exc:
                logger.warning(
                    "failed to read chat history for profile activity",
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    error=str(exc),
                )
                lines = []

            for line in lines:
                if not isinstance(line, dict) or line.get("kind") != "turn_meta":
                    continue
                usage_total = _usage_total(line.get("usage"))
                if usage_total <= 0:
                    continue
                line_total_tokens += usage_total
                line_turns += 1
                timestamp = _parse_timestamp(line.get("ts"))
                if timestamp is None:
                    continue
                usage_date = timestamp.astimezone(UTC).date()
                if from_date <= usage_date <= to_date:
                    bucket = buckets[usage_date]
                    bucket.total_tokens += usage_total
                    bucket.turn_count += 1
                    bucket.chat_ids.add(chat_id)

            chat_total_tokens = meta_total_tokens or line_total_tokens
            total_tokens += chat_total_tokens
            total_turns += meta_turns or line_turns
            if model is not None:
                model_token_counts[model] += chat_total_tokens

    active_days = sum(
        1 for bucket in buckets.values() if bucket.total_tokens > 0 or bucket.turn_count > 0
    )
    top_model = None
    if model_chat_counts:
        model, chat_count = sorted(
            model_chat_counts.items(),
            key=lambda item: (-item[1], item[0]),
        )[0]
        top_model = ProfileTopModel(
            model=model,
            chat_count=chat_count,
            total_tokens=model_token_counts[model],
        )

    daily_usage = [
        ProfileDailyUsage(
            date=usage_date.isoformat(),
            total_tokens=bucket.total_tokens,
            chat_count=len(bucket.chat_ids),
            turn_count=bucket.turn_count,
        )
        for usage_date, bucket in sorted(buckets.items())
    ]

    return ProfileActivityResponse(
        period_days=period_days,
        **{
            "from": from_date.isoformat(),
        },
        to=to_date.isoformat(),
        generated_at=generated_at,
        totals=ProfileActivityTotals(
            chats=total_chats,
            turns=total_turns,
            workspaces=len(workspaces),
            total_tokens=total_tokens,
            active_days=active_days,
        ),
        top_model=top_model,
        daily_usage=daily_usage,
    )
