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
from local_runtime.persistence.chat.history_codec import load_for_ui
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
        session.add(
            WorkspaceModel(
                id="ws1",
                workspace_root="/tmp/ws1",
                client_context={},
            )
        )
        await session.flush()
        session.add(
            ChatModel(
                id="chat1",
                user_id="user1",
                workspace_id="ws1",
                title="Test",
            )
        )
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
    message_metadata = {}


class _StopTranslator:
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        yield {"type": "text_delta", "text": "partial answer"}
        await asyncio.Event().wait()

    def build_committed_parts(self):
        return "partial answer", [{"type": "text", "text": "partial answer"}]


class _NeverEndingAgent:
    def run_stream_events(self, user_prompt, **kwargs):
        async def _events():
            await asyncio.Event().wait()
            if False:
                yield {}

        return aclosing(_events())


@pytest.mark.asyncio
async def test_user_stop_persists_partial_output_and_finishes_done(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _StopTranslator)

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

    lifecycle_events: list[ChatLifecycleEvent] = []
    subscription = runtime_events.bus.subscribe_sync(
        lambda event: lifecycle_events.append(event.event),
        domain=CHATLIFECYCLE_DOMAIN,
        scope="chat1",
    )
    stream_events: list[dict] = []

    async def _consume() -> None:
        async for event in agent.run_turn(prompt="hello"):
            stream_events.append(event)

    task = asyncio.create_task(_consume())
    for _ in range(50):
        if any(event.get("type") == "text_delta" for event in stream_events):
            break
        await asyncio.sleep(0.01)

    assert await agent.request_stop() is True
    await task
    runtime_events.bus.dispose(subscription)

    # The done says why the turn ended, so connected clients show it stopped.
    assert stream_events[-1] == {"type": "done", "finish_reason": "user_stopped"}
    assert agent.state == ChatAgentState.IDLE
    assert lifecycle_events[-3:] == [
        ChatLifecycleEvent.STOP_REQUESTED,
        ChatLifecycleEvent.STOP_READY_TO_PERSIST,
        ChatLifecycleEvent.PERSIST_SUCCEEDED,
    ]

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert assistant["content"] == "partial answer"
    assert assistant["finish_reason"] == "user_stopped"
