"""Background-process reaping on ChatAgent teardown / backend replacement.

The upstream ``LocalBackend`` tracks detached background shells in an in-memory
registry that nothing reaps on its own — closing a chat or swapping the backend
would orphan them. ``ChatAgent`` reaps via ``kill_all_background`` on close and
on a genuine backend replacement (never when the same backend is reused across a
rebuild, and never on idle suspend).
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.services import ChatServices


class _FakeBackend:
    """Records reap calls; mimics the LocalBackend surface we touch."""

    def __init__(self, root: str = "/ws") -> None:
        self.root_dir = root
        self.reaped = 0

    def kill_all_background(self) -> None:
        self.reaped += 1


def _build_chat_agent(tmp_path: Path, **overrides) -> ChatAgent:
    return ChatAgent(
        chat_id="chat_x",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=MagicMock(),
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=MagicMock(),
            chat_meta_store=MagicMock(data_root=tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            **overrides,
        ),
    )


def test_reap_background_is_best_effort() -> None:
    agent = ChatAgent.__new__(ChatAgent)  # no __init__ needed for this helper
    # None backend and a backend without the method are both no-ops.
    agent._reap_background(None)
    agent._reap_background(SimpleNamespace())

    backend = _FakeBackend()
    agent._reap_background(backend)
    assert backend.reaped == 1

    # A failing reaper is swallowed, not raised.
    boom = MagicMock()
    boom.kill_all_background.side_effect = RuntimeError("nope")
    agent._reap_background(boom)  # must not raise


@pytest.mark.asyncio
async def test_close_reaps_background(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    backend = _FakeBackend()
    agent._backend = backend

    await agent.close()

    assert backend.reaped == 1


@pytest.mark.asyncio
async def test_suspend_does_not_reap_background(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    backend = _FakeBackend()
    agent._backend = backend

    await agent.suspend()

    assert backend.reaped == 0


def test_apply_built_runtime_reaps_only_on_backend_swap(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    old = _FakeBackend("/ws")
    agent._backend = old

    # Same backend object carried across a rebuild → no reap, registry survives.
    same_runtime = MagicMock(backend=old)
    agent._apply_built_runtime(same_runtime)
    assert old.reaped == 0

    # A genuine swap (new backend built for a changed root) → old is reaped.
    new = _FakeBackend("/ws2")
    changed_runtime = MagicMock(backend=new)
    agent._apply_built_runtime(changed_runtime)
    assert old.reaped == 1
    assert new.reaped == 0


def test_a_backend_reports_task_changes_under_its_chat(tmp_path: Path) -> None:
    changes: list[str] = []
    agent = _build_chat_agent(tmp_path, task_change=changes.append)
    backend = _FakeBackend()
    backend.on_task_change = None

    agent._apply_built_runtime(MagicMock(backend=backend))
    backend.on_task_change()

    assert changes == ["chat_x"]
