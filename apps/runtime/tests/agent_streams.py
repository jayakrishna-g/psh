"""Test helper: iterate a pydantic-ai agent's event stream the v2 way."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any


async def stream_events(agent: Any, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
    """Yield ``agent.run_stream_events(...)`` events inside ``async with`` —
    bare iteration is deprecated in pydantic-ai 1.10x and gone in v2."""
    async with agent.run_stream_events(*args, **kwargs) as stream:
        async for event in stream:
            yield event
