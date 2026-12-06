"""The SDK worker compares the live agent against the preferences that were stored.

The HTTP PATCH handler hands the agent ``chat.metadata["composer_preferences"]``
— what the next build will read. The worker used to hand it the object it had
just constructed; the two agree only while both sides normalize the same way.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from cairnly_runtime import _worker as worker_mod


async def test_worker_compares_the_agent_against_the_stored_preferences() -> None:
    stored = {"mode": "edit", "llm_id": "model-2", "thinking_level": None}  # as normalized on write
    agent = MagicMock()
    state = worker_mod.WorkerState()
    state.chat_id = "chat-1"
    state.model = "model-2"
    state.user_id, state.user_email = "u1", None
    state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(
            update_chat=AsyncMock(return_value=SimpleNamespace(metadata={"composer_preferences": stored}))
        ),
        chat_agents=SimpleNamespace(get=lambda chat_id: agent if chat_id == "chat-1" else None),
    )

    await state._update_chat_preferences(runtime_mode="edit")

    agent.invalidate_for_preferences.assert_called_once()
    (passed,), _ = agent.invalidate_for_preferences.call_args
    assert passed is stored, "the stored row, not a freshly built object"


async def test_worker_without_a_live_agent_only_stores() -> None:
    state = worker_mod.WorkerState()
    state.chat_id, state.model = "chat-1", "model-2"
    update = AsyncMock(return_value=SimpleNamespace(metadata={"composer_preferences": {}}))
    state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(update_chat=update),
        chat_agents=SimpleNamespace(get=lambda chat_id: None),
    )

    await state._update_chat_preferences(runtime_mode="edit")

    update.assert_awaited_once()
