"""0.4 — request_stop / suspend make their state-dependent decisions atomically
under the lifecycle lock (single writer)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore


def _make_agent(tmp_path: Path) -> ChatAgent:
    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()
    return ChatAgent(
        chat_id="chat1",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=chat_service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=MagicMock(),
            chat_meta_store=ChatMetaStore(tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
        ),
    )


@pytest.mark.asyncio
async def test_request_stop_returns_false_when_turn_already_left_streaming(
    tmp_path: Path,
) -> None:
    agent = _make_agent(tmp_path)
    controller = agent._lifecycle_controller
    # Drive the lifecycle to PERSISTING (a turn that already finished streaming).
    await controller.prepare_requested()
    await controller.prepare_succeeded()
    await controller.turn_started()
    await controller.turn_completed()
    assert agent.state == ChatAgentState.PERSISTING

    live = asyncio.create_task(asyncio.sleep(5))
    agent._current_task = live
    try:
        assert await agent.request_stop() is False  # guard rejects: not streaming
        assert not live.done()  # the task was NOT cancelled
    finally:
        live.cancel()


@pytest.mark.asyncio
async def test_request_stop_returns_false_without_active_task(tmp_path: Path) -> None:
    agent = _make_agent(tmp_path)
    agent._current_task = None
    assert await agent.request_stop() is False


@pytest.mark.asyncio
async def test_suspend_is_noop_when_not_idle_or_error(tmp_path: Path) -> None:
    agent = _make_agent(tmp_path)
    assert agent.state == ChatAgentState.UNBUILT
    await agent.suspend()  # transition_if rejects UNBUILT -> no-op
    assert agent.state == ChatAgentState.UNBUILT


def test_saving_unchanged_composer_preferences_does_not_rebuild(tmp_path: Path) -> None:
    from local_runtime.schemas.common import ComposerPreferences

    agent = _make_agent(tmp_path)
    agent.invalidate_for_preferences(ComposerPreferences(llm_id="model-a", mode="edit"))
    assert not agent._invalidated, "nothing built yet: the next turn builds from storage"

    agent._agent = MagicMock()
    agent._composer_prefs = ComposerPreferences(llm_id="model-a", mode="edit")
    agent.invalidate_for_preferences(ComposerPreferences(llm_id="model-a", mode="edit"))
    assert not agent._invalidated
    agent.invalidate_for_preferences({"llm_id": "model-a", "mode": "edit"})
    assert not agent._invalidated

    agent.invalidate_for_preferences(ComposerPreferences(llm_id="model-b", mode="edit"))
    assert agent._invalidated
