"""Integration: the watcher's downstream effect — SessionManager.invalidate_
workspace marks only the agents bound to the changed workspace stale.

(The watcher firing its callback is covered by test_file_watcher; this covers
the callback's effect.)"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.settings import RuntimeSettings

pytestmark = pytest.mark.workspace


def _manager(tmp_path: Path) -> SessionManager:
    settings = RuntimeSettings(dev_mode=True, default_cwd=tmp_path, db_path=tmp_path / "t.db")
    return SessionManager(settings, MagicMock(), session_factory=MagicMock())


async def test_invalidate_workspace_marks_only_matching_agents(tmp_path: Path) -> None:
    manager = _manager(tmp_path)

    agent_a = MagicMock()
    agent_a.workspace_id = "wsA"
    agent_a.invalidate = MagicMock()
    agent_b = MagicMock()
    agent_b.workspace_id = "wsB"
    agent_b.invalidate = MagicMock()

    async def _make_a():
        return agent_a

    async def _make_b():
        return agent_b

    await manager.chat_agents.get_or_create("chat-a", _make_a)
    await manager.chat_agents.get_or_create("chat-b", _make_b)

    count = manager.invalidate_workspace("wsA")

    assert count == 1
    agent_a.invalidate.assert_called_once()
    agent_b.invalidate.assert_not_called()
