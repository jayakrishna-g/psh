"""0.3 — ERROR is recoverable: a chat that hit a turn/persistence failure must
not be bricked on the next turn."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import local_runtime.chat.turn.runner as turn_runner_module
import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import CHATLIFECYCLE_DOMAIN
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)


@pytest.fixture
async def message_store(tmp_path: Path) -> AsyncIterator[MessageStore]:
    engine = await create_engine(tmp_path / "index.db")
    await init_tables(engine)
    sessionmaker = create_session_factory(engine)
    async with sessionmaker() as session:
        session.add(WorkspaceModel(id="ws1", workspace_root="/tmp/ws1", client_context={}))
        await session.flush()
        session.add(ChatModel(id="chat1", user_id="user1", workspace_id="ws1", title="Test"))
        await session.commit()
    store = MessageStore(data_root=tmp_path, sessionmaker=sessionmaker)
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    try:
        yield store
    finally:
        await engine.dispose()


class _FakePersisted:
    service_name = "edit"
    model_name = "llm-x"
    finish_reason = "stop"
    usage = None
    message_metadata: dict = {}


class _RaisingTranslator:
    """Yields one delta, then raises — drives the turn into ERROR."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        yield {"type": "text_delta", "text": "partial"}
        raise ValueError("kaboom")

    def build_committed_parts(self):
        return "partial", [{"type": "text", "text": "partial"}]


class _NeverEndingAgent:
    def run_stream_events(self, user_prompt, **kwargs):
        async def _events():
            await asyncio.Event().wait()
            if False:
                yield {}

        return aclosing(_events())


def _make_agent(
    tmp_path: Path, message_store: MessageStore
) -> tuple[ChatAgent, RuntimeEventApp]:
    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()
    runtime_events = RuntimeEventApp()
    agent = ChatAgent(
        chat_id="chat1",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=chat_service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=message_store,
            chat_meta_store=ChatMetaStore(tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            lifecycle_publisher=ChatLifecyclePublisher(runtime_events),
            lifecycle_snapshot_reader=ChatLifecycleSnapshotReader(runtime_events),
        ),
    )

    async def fake_build(self):
        self.workspace_id = "ws1"
        self._user_id = "user1"
        self._llm_id = "llm-x"
        self._harness_mode = "edit"
        self._agent = _NeverEndingAgent()
        self._model = object()
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = []

    agent._build = fake_build.__get__(agent, ChatAgent)
    return agent, runtime_events


async def _run_failing_turn(agent: ChatAgent) -> None:
    with pytest.raises(ValueError):
        async for _ in agent.run_turn(prompt="hello"):
            pass


def _record_lifecycle(
    runtime_events: RuntimeEventApp,
) -> tuple[list[ChatLifecycleEvent], object]:
    events: list[ChatLifecycleEvent] = []
    sub = runtime_events.bus.subscribe_sync(
        lambda event: events.append(event.event),
        domain=CHATLIFECYCLE_DOMAIN,
        scope="chat1",
    )
    return events, sub


@pytest.mark.asyncio
async def test_turn_failure_persists_and_lands_in_error(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _RaisingTranslator)
    agent, runtime_events = _make_agent(tmp_path, message_store)
    events, sub = _record_lifecycle(runtime_events)

    await _run_failing_turn(agent)
    runtime_events.bus.dispose(sub)

    assert agent.state == ChatAgentState.ERROR
    assert events[-2:] == [
        ChatLifecycleEvent.TURN_FAILED,
        ChatLifecycleEvent.PERSIST_FAILED,
    ]


@pytest.mark.asyncio
async def test_next_turn_after_error_recovers_instead_of_raising(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _RaisingTranslator)
    agent, runtime_events = _make_agent(tmp_path, message_store)

    # Turn 1 fails -> ERROR.
    await _run_failing_turn(agent)
    assert agent.state == ChatAgentState.ERROR

    # Turn 2 must NOT raise "Invalid ChatLifecycle event 'turn_started' from
    # 'error'"; it recovers (ERROR_RECOVERED) then starts a fresh turn.
    events, sub = _record_lifecycle(runtime_events)
    await _run_failing_turn(agent)  # raises ValueError again, not the SM error
    runtime_events.bus.dispose(sub)

    assert ChatLifecycleEvent.ERROR_RECOVERED in events
    assert ChatLifecycleEvent.TURN_STARTED in events
    assert events.index(ChatLifecycleEvent.ERROR_RECOVERED) < events.index(
        ChatLifecycleEvent.TURN_STARTED
    )


@pytest.mark.asyncio
async def test_error_recovery_is_idempotent_under_double_failure(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _RaisingTranslator)
    agent, _ = _make_agent(tmp_path, message_store)

    await _run_failing_turn(agent)
    assert agent.state == ChatAgentState.ERROR
    await _run_failing_turn(agent)
    assert agent.state == ChatAgentState.ERROR  # recovered + re-failed, not stuck/crashed
