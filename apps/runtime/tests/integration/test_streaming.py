"""Integration: assistant text actually streams to the consumer in deltas.

Drives ``run_stream_events`` (the runtime's real streaming path — what
``StreamEventTranslator`` turns into ``text_delta`` wire events) and asserts the
text arrives incrementally across multiple events, reassembling to the full
message.
"""

from __future__ import annotations

from typing import Any

import pytest

from tests.agent_streams import stream_events
from tests.integration.conftest import HarnessWorld
from tests.integration.llm_mock import ScriptedLLM, text_step

pytestmark = pytest.mark.streaming


def _text_pieces(events: list[Any]) -> list[str]:
    """Incremental text: the first chunk from ``PartStartEvent`` plus each
    ``PartDeltaEvent`` delta. ``PartEndEvent`` is ignored — its ``part`` carries
    the full accumulated text and would double-count."""
    pieces: list[str] = []
    for ev in events:
        name = type(ev).__name__
        if name == "PartStartEvent":
            part = getattr(ev, "part", None)
            content = getattr(part, "content", None)
            if isinstance(content, str) and content:
                pieces.append(content)
        elif name == "PartDeltaEvent":
            delta = getattr(ev, "delta", None)
            content_delta = getattr(delta, "content_delta", None)
            if isinstance(content_delta, str) and content_delta:
                pieces.append(content_delta)
    return pieces


async def test_text_streams_in_multiple_deltas(harness_world: HarnessWorld) -> None:
    message = "Hello streaming world from the mock"
    llm = ScriptedLLM([text_step(message, chunks=5)])
    agent = harness_world.agent(llm)

    events = [
        ev async for ev in stream_events(agent, "say hi", deps=harness_world.deps)
    ]
    pieces = _text_pieces(events)

    assert "".join(pieces) == message
    assert len(pieces) > 1  # genuinely streamed in pieces, not one blob


async def test_full_streamed_output_matches(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM([text_step("complete answer", chunks=3)])
    agent = harness_world.agent(llm)

    async with agent.run_stream("question", deps=harness_world.deps) as stream:
        text = await stream.get_output()

    assert text == "complete answer"
