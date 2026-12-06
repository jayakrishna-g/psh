"""Small local helpers for feedback comments.

This module intentionally avoids network/provider calls. Provider-backed
translation and richer PII detection can layer on top later.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

FeedbackLanguage = Literal["en", "zh", "unknown"]
PiiRedactionStatus = Literal[
    "redacted", "no_pii_detected", "skipped_metadata_only", "failed"
]
TranslationStatus = Literal["not_needed", "pending", "not_requested"]

_EMAIL_RE = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.IGNORECASE)
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_PHONE_RE = re.compile(r"(?<!\d)(?:\+?\d[\d\s().-]{7,}\d)(?!\d)")
# Narrower ID-ish pattern: common explicit labels followed by an alphanumeric
# value, avoiding false positives on everyday words like "task_id: abc123".
_ID_RE = re.compile(
    r"\b(?:employee[-_]?id|emp[-_]?id|token|secret[-_]?key|api[-_]?key|ssn|"
    r"pass(?:word|wd)?)\s*[:=]\s*([A-Za-z0-9_-]{6,})\b",
    re.IGNORECASE,
)

_ENTITY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("EMAIL", _EMAIL_RE),
    ("URL", _URL_RE),
    ("PHONE", _PHONE_RE),
    ("ID", _ID_RE),
]


@dataclass(frozen=True)
class FeedbackSanitization:
    """Result of PII detection/redaction on a feedback comment."""

    sanitized_text: str | None
    status: PiiRedactionStatus
    entities: list[str]


def normalize_feedback_comment(comment: str | None, *, max_length: int = 2000) -> str | None:
    if not isinstance(comment, str):
        return None
    normalized = comment.strip()
    if not normalized:
        return None
    return normalized[:max_length]


def detect_feedback_language(comment: str | None) -> FeedbackLanguage | None:
    if not comment:
        return None
    if any("\u4e00" <= char <= "\u9fff" for char in comment):
        return "zh"
    if any(("a" <= char.lower() <= "z") for char in comment):
        return "en"
    return "unknown"


def sanitize_feedback_comment(comment: str | None) -> FeedbackSanitization:
    """Detect common PII-like patterns and replace them with placeholders.

    This is a lightweight, regex-only sanitizer suitable for short feedback
    comments. It does not replace a dedicated NLP/NER redaction pipeline.
    """
    if not comment:
        return FeedbackSanitization(None, "skipped_metadata_only", [])

    counters: dict[str, int] = {}
    entities: list[str] = []
    sanitized = comment

    def _replace(match: re.Match[str], entity_type: str) -> str:
        nonlocal sanitized
        counters[entity_type] = counters.get(entity_type, 0) + 1
        if entity_type not in entities:
            entities.append(entity_type)
        return f"[{entity_type}_{counters[entity_type]}]"

    try:
        for entity_type, pattern in _ENTITY_PATTERNS:
            sanitized = pattern.sub(
                lambda m, et=entity_type: _replace(m, et),
                sanitized,
            )
    except Exception:
        return FeedbackSanitization(None, "failed", [])

    if entities:
        return FeedbackSanitization(sanitized, "redacted", entities)
    return FeedbackSanitization(sanitized, "no_pii_detected", [])


def pii_redaction_status(comment: str | None) -> PiiRedactionStatus:
    """Backward-compatible detection-only status."""
    return sanitize_feedback_comment(comment).status


def translation_status_for_language(language: str | None) -> TranslationStatus:
    if language is None:
        return "not_requested"
    if language == "en":
        return "not_needed"
    return "pending"
