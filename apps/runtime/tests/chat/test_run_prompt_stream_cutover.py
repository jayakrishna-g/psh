"""Cutover step C — SessionManager.run_prompt routes the turn through ONE
per-turn ChatStream: run_turn output AND capability emitters share it, and a
single Socket.IO output path drains it.

Asserts the event-name contract (what the client sees) and ordering, plus that
mid-turn capability emits interleave correctly into the single output stream.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.harness.capabilities.core.events import emit_stream_event
from local_runtime.harness.capabilities.plan.events import emit_plan_saved


@pytest.fixture
async def manager(tmp_path: Path, tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    workspace = await manager.workspace_store.upsert(str(tmp_path))
    await manager.store.create_chat(user_id="test-user", chat_id="chat1", workspace_id=workspace.id)
    await manager.message_store.init_chat(workspace_id=workspace.id, chat_id="chat1")
    yield manager
    await manager.close_all()


class _PlainAgent:
    """Yields two deltas then done — a normal turn."""

    state = "idle"

    async def run_turn(
        self,
        *,
        prompt,
        submission_id=None,
        submission_payload_hash=None,
        mode="append",
        parent_message_id=None,
        images=None,
        queue_id=None,
        scratch_draft_id=None,
        scratch_refs=None,
        runtime_event=None,
        scheduled_task=None,
    ):
        yield {"type": "text_delta", "text": "hi"}
        yield {"type": "done"}


class _CapabilityEmittingAgent:
    """Mid-turn, a capability publishes a plan_saved + a custom stream event via
    the public emit_* APIs (which must route into the per-turn stream)."""

    state = "idle"

    async def run_turn(
        self,
        *,
        prompt,
        submission_id=None,
        submission_payload_hash=None,
        mode="append",
        parent_message_id=None,
        images=None,
        queue_id=None,
        scratch_draft_id=None,
        scratch_refs=None,
        runtime_event=None,
        scheduled_task=None,
    ):
        yield {"type": "text_delta", "text": "a"}
        await emit_plan_saved({"plan": {"id": "p1"}})
        await emit_stream_event("custom_event", {"k": "v"})
        yield {"type": "done"}


@pytest.mark.asyncio
async def test_run_prompt_normal_turn_event_order(manager: SessionManager) -> None:
    agent = _PlainAgent()
    manager._get_or_build_agent = lambda chat_id: _ret(agent)

    seen = []
    async for ev in manager.run_prompt("chat1", prompt="hi"):
        seen.append(ev)

    assert [e["type"] for e in seen] == ["text_delta", "done"]


@pytest.mark.asyncio
async def test_run_prompt_capability_emits_interleave(manager: SessionManager) -> None:
    agent = _CapabilityEmittingAgent()
    manager._get_or_build_agent = lambda chat_id: _ret(agent)

    seen = []
    async for ev in manager.run_prompt("chat1", prompt="hi"):
        seen.append(ev)

    types = [e["type"] for e in seen]
    # The capability events appear in the single output, in emit order, between
    # the producer's text_delta and done.
    assert types == ["text_delta", "plan_saved", "custom_event", "done"]
    plan = next(e for e in seen if e["type"] == "plan_saved")
    assert plan["plan"] == {"id": "p1"}


async def _ret(agent):
    return agent
