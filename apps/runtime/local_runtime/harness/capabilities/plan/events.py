"""Plan-saved emitter — publishes a ``plan_saved`` event into the per-turn
ChatStream.

The plan capability calls :func:`emit_plan_saved` from a tool function; it
publishes into the turn stream bound by ``run_prompt`` (turn_context). Outside a
turn (CLI / unit tests with no bound stream) the publish is a graceful no-op.
"""

from __future__ import annotations

from typing import Any

from local_runtime.chat.stream.turn_context import publish_turn_event


async def emit_plan_saved(payload: dict[str, Any]) -> None:
    await publish_turn_event("plan_saved", payload)
