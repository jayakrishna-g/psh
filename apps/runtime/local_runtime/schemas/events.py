"""Typed runtime event envelopes."""

from __future__ import annotations

from datetime import UTC, datetime

from pydantic import BaseModel, ConfigDict, Field


def utcnow() -> datetime:
    return datetime.now(UTC)


class RuntimeEvent(BaseModel):
    """Base event envelope for runtime-internal fanout."""

    type: str
    domain: str
    scope_key: str | None = None
    sequence: int = 0
    timestamp: datetime = Field(default_factory=utcnow)

    model_config = ConfigDict(frozen=True)
