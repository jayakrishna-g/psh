"""Storage-agnostic chat domain models."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field

from .content_parts import normalize_content_parts


class Chat(BaseModel):
    """Storage-agnostic chat model shared by gateway and local runtime."""

    model_config = ConfigDict(validate_assignment=True)

    chat_id: str
    user_id: str
    title: str | None = None
    status: str = Field(default="active")
    is_pinned: bool = Field(default=False)
    metadata: dict[str, Any] = Field(default_factory=dict)
    extra: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class ChatMessage(BaseModel):
    """Storage-agnostic chat message model shared by gateway and local runtime."""

    model_config = ConfigDict(validate_assignment=True)

    message_id: str
    chat_id: str
    user_id: str
    role: str
    content: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    sequence: int | None = None
    parent_message_id: str | None = None
    variant_count: int = Field(default=1)
    variant_position: int | None = None
    content_parts: list[dict[str, Any]] | None = None
    service_name: str | None = None
    model_name: str | None = None
    finish_reason: str | None = None
    usage: dict[str, Any] | None = None
    request_params: dict[str, Any] | None = None
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))

    def normalized_content_parts(self) -> list[dict[str, Any]]:
        """Return validated content parts in chronological order."""
        return normalize_content_parts(self.content_parts)


FeedbackRating = Literal["up", "down"]
FeedbackReason = Literal[
    # Negative reasons (thumbs-down)
    "incorrect_or_incomplete",
    "did_not_follow_instructions",
    "off_track_wrong_scope",
    "lost_context",
    "slow_or_buggy",
    "safety_or_legal_concern",
    "inappropriate_tone",
    "not_satisfied_with_answer",
    "error",
    # Positive reasons (thumbs-up)
    "solved_my_task",
    "followed_my_instructions",
    "good_code_quality",
    "fast_and_efficient",
    "useful_autonomy",
    # Shared
    "other",
]


class MessageFeedback(BaseModel):
    """User feedback for a single assistant message."""

    model_config = ConfigDict(validate_assignment=True)

    feedback_id: str
    chat_id: str
    message_id: str
    user_id: str
    rating: FeedbackRating
    surface: str | None = None
    feedback_source: str | None = None
    reason: FeedbackReason | None = None
    reasons: list[FeedbackReason] | None = None
    original_feedback: str | None = None
    sanitized_feedback: str | None = None
    translated_feedback: str | None = None
    feedback_language: str | None = None
    translation_status: str = "not_requested"
    langfuse_trace_id: str | None = None
    litellm_trace_id: str | None = None
    langfuse_generation_id: str | None = None
    pii_redaction_status: str = "not_required_metadata_only"
    pii_entities: list[str] = Field(default_factory=list)
    model_name: str | None = None
    service_name: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


def normalize_feedback_rating(rating: str) -> FeedbackRating:
    normalized = rating.strip().lower()
    if normalized in {"up", "thumbs_up", "positive", "good"}:
        return "up"
    if normalized in {"down", "thumbs_down", "negative", "bad"}:
        return "down"
    raise ValueError("Feedback rating must be 'up' or 'down'")


_VALID_FEEDBACK_REASONS: frozenset[str] = frozenset(get_args(FeedbackReason))

_NEGATIVE_FEEDBACK_REASONS: frozenset[str] = frozenset(
    {
        "incorrect_or_incomplete",
        "did_not_follow_instructions",
        "off_track_wrong_scope",
        "lost_context",
        "slow_or_buggy",
        "safety_or_legal_concern",
        "inappropriate_tone",
        "not_satisfied_with_answer",
        "error",
        "other",
    }
)
_POSITIVE_FEEDBACK_REASONS: frozenset[str] = frozenset(
    {
        "solved_my_task",
        "followed_my_instructions",
        "good_code_quality",
        "fast_and_efficient",
        "useful_autonomy",
        "other",
    }
)


def _allowed_reasons_for_rating(rating: FeedbackRating | None) -> frozenset[str]:
    if rating == "up":
        return _POSITIVE_FEEDBACK_REASONS
    if rating == "down":
        return _NEGATIVE_FEEDBACK_REASONS
    return _VALID_FEEDBACK_REASONS


def normalize_feedback_reason(
    reason: str | None, rating: FeedbackRating | None = None
) -> FeedbackReason | None:
    if reason is None:
        return None
    normalized = reason.strip().lower()
    if normalized not in _allowed_reasons_for_rating(rating):
        raise ValueError("Feedback reason is not supported")
    return normalized  # type: ignore[return-value]


def normalize_feedback_reasons(
    reasons: list[str] | None, rating: FeedbackRating | None = None
) -> list[FeedbackReason] | None:
    """Normalize a list of feedback reason strings into validated FeedbackReason values.

    Returns None if the input is None or empty. Raises ValueError if any
    individual reason is not in the allowed set - or, when `rating` is given,
    not in the subset of reasons valid for that rating (e.g. a "up" rating
    can't carry a negative-only reason like "slow_or_buggy").
    """
    if not reasons:
        return None
    allowed = _allowed_reasons_for_rating(rating)
    normalized: list[FeedbackReason] = []
    for raw in reasons:
        value = raw.strip().lower()
        if value not in allowed:
            raise ValueError(f"Feedback reason '{raw}' is not supported")
        normalized.append(value)  # type: ignore[arg-type]
    return normalized


class VariantInfo(BaseModel):
    """Summary of a same-role variant at a fork point."""

    message_id: str
    role: str
    content_preview: str = ""
    model_name: str | None = None
    created_at: datetime

    @classmethod
    def from_message(cls, message: ChatMessage) -> VariantInfo:
        return cls(
            message_id=message.message_id,
            role=message.role,
            content_preview=(message.content or "")[:120],
            model_name=message.model_name,
            created_at=message.created_at,
        )

    @classmethod
    def from_domain(cls, message: ChatMessage) -> VariantInfo:
        """Backward-compatible alias for gateway response builders."""
        return cls.from_message(message)


def normalize_chat_metadata(
    chat_id: str,
    metadata: dict[str, Any] | None,
) -> dict[str, Any]:
    """Normalize shared chat metadata fields."""
    safe = {key: value for key, value in (metadata or {}).items() if value is not None}
    safe["platform"] = safe.get("platform") or "web"
    safe["external_chat_id"] = safe.get("external_chat_id") or chat_id
    active_leaf = safe.get("active_leaf_message_id")
    safe["active_leaf_message_id"] = active_leaf if isinstance(active_leaf, str) and active_leaf else None
    selected_at = safe.get("active_leaf_selected_at")
    safe["active_leaf_selected_at"] = selected_at if isinstance(selected_at, str) else None
    safe.pop("latest_branch_id", None)
    return safe
