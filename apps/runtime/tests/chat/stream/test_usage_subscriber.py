"""2.3 — usage subscriber (drop-oldest, zero-suppression preserved)."""

from __future__ import annotations

import pytest
from local_runtime.chat.stream.events import ContextUsage, TextDelta
from local_runtime.chat.stream.usage_subscriber import (
    UsageSubscriber,
    coerce_tokens,
    should_suppress_zero,
)


def test_should_suppress_zero_only_over_active_segment() -> None:
    assert should_suppress_zero(0, 5) is True
    assert should_suppress_zero(0, 0) is False  # no active segment -> allow
    assert should_suppress_zero(10, 5) is False  # non-zero update -> allow


def test_coerce_tokens_handles_missing_and_bad() -> None:
    assert coerce_tokens({"context_tokens_estimate": 7}) == 7
    assert coerce_tokens({"context_tokens_estimate": "9"}) == 9
    assert coerce_tokens({}) is None
    assert coerce_tokens({"context_tokens_estimate": "x"}) is None


@pytest.mark.asyncio
async def test_updates_on_positive_tokens() -> None:
    updates: list[dict] = []

    async def existing() -> int:
        return 0

    async def update(payload: dict) -> None:
        updates.append(payload)

    sub = UsageSubscriber(existing_tokens=existing, update=update)
    await sub(ContextUsage({"type": "context_usage", "context_tokens_estimate": 42}))
    assert len(updates) == 1


@pytest.mark.asyncio
async def test_zero_suppressed_over_active_segment() -> None:
    updates: list[dict] = []

    async def existing() -> int:
        return 100  # active segment has tokens

    async def update(payload: dict) -> None:
        updates.append(payload)

    sub = UsageSubscriber(existing_tokens=existing, update=update)
    await sub(ContextUsage({"type": "context_usage", "context_tokens_estimate": 0}))
    assert updates == []  # suppressed


@pytest.mark.asyncio
async def test_zero_allowed_when_no_active_segment() -> None:
    updates: list[dict] = []

    async def existing() -> int:
        return 0

    async def update(payload: dict) -> None:
        updates.append(payload)

    sub = UsageSubscriber(existing_tokens=existing, update=update)
    await sub(ContextUsage({"type": "context_usage", "context_tokens_estimate": 0}))
    assert len(updates) == 1  # no active segment -> the zero is written


@pytest.mark.asyncio
async def test_ignores_non_context_usage_events() -> None:
    async def existing() -> int:
        return 0

    async def update(payload: dict) -> None:
        raise AssertionError("should not update for non-usage events")

    sub = UsageSubscriber(existing_tokens=existing, update=update)
    await sub(TextDelta.of("x"))  # no raise
