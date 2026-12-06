"""Golden capture of ChatAgent.run_turn's wire-dict output.

Pins the exact sequence of wire-event ``type``s the *real* run_turn yields for a
normal turn and a user-stop turn. This is the safety net for the Phase 2.3
streaming cutover: any change to run_turn's production path must reproduce these
sequences (the client/socket-io contract).

Modeled on tests/chat/test_chat_agent_stop_behavior.py's proven harness.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import local_runtime.chat.turn.runner as turn_runner_module
import local_runtime.chat.turn.seed as turn_seed_module
import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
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


class _CompletingTranslator:
    """Yields two text deltas then returns — a normal completing turn."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        yield {"type": "text_delta", "text": "Hello "}
        yield {"type": "text_delta", "text": "world"}

    def build_committed_parts(self):
        return "Hello world", [{"type": "text", "text": "Hello world"}]


class _StopTranslator:
    """Yields one delta then blocks forever — drives the user-stop path."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        yield {"type": "text_delta", "text": "partial answer"}
        await asyncio.Event().wait()

    def build_committed_parts(self):
        return "partial answer", [{"type": "text", "text": "partial answer"}]


class _FiniteAgent:
    def run_stream_events(self, user_prompt, **kwargs):
        async def _events():
            if False:
                yield {}

        return aclosing(_events())


class _NeverEndingAgent:
    def run_stream_events(self, user_prompt, **kwargs):
        async def _events():
            await asyncio.Event().wait()
            if False:
                yield {}

        return aclosing(_events())


def _make_agent(tmp_path: Path, message_store: MessageStore, agent_obj) -> ChatAgent:
    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()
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
        ),
    )

    async def fake_build(self):
        self.workspace_id = "ws1"
        self._user_id = "user1"
        self._llm_id = "llm-x"
        self._llm_display_name = "Catalog Model"
        self._harness_mode = "edit"
        self._agent = agent_obj
        self._model = SimpleNamespace(model_name="provider-model-id")
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = []

    agent._build = fake_build.__get__(agent, ChatAgent)
    return agent


@pytest.mark.asyncio
async def test_normal_turn_golden_wire_sequence(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _CompletingTranslator)
    agent = _make_agent(tmp_path, message_store, _FiniteAgent())

    events: list[dict] = []
    async for event in agent.run_turn(prompt="hello"):
        events.append(event)

    types = [e["type"] for e in events]
    # Pinned golden: the EXACT wire-event sequence the real run_turn yields for
    # this completing turn (captured from live behavior via a standalone run,
    # not predicted). The _CompletingTranslator fake emits no usage event.
    assert types == [
        "prompt_committed",
        "status",
        "text_delta",
        "text_delta",
        "committed_message",
        "done",
    ]
    deltas = [e for e in events if e["type"] == "text_delta"]
    assert [d["text"] for d in deltas] == ["Hello ", "world"]
    requesting = next(e for e in events if e.get("status") == "requesting_completion")
    assert requesting["message"] == "Requesting completion from Catalog Model."
    # committed_message strictly precedes done.
    assert types.index("committed_message") < types.index("done")
    assert agent.state == ChatAgentState.IDLE


@pytest.mark.asyncio
async def test_prompt_commit_precedes_scratchpad_scope_binding_failure(
    tmp_path: Path, message_store: MessageStore
) -> None:
    agent = _make_agent(tmp_path, message_store, _FiniteAgent())
    agent._bind_active_scratchpad_scope = AsyncMock(
        side_effect=RuntimeError("provider authorization failed")
    )

    events: list[dict] = []
    with pytest.raises(RuntimeError, match="provider authorization failed"):
        async for event in agent.run_turn(prompt="hello"):
            events.append(event)

    assert [event["type"] for event in events] == ["prompt_committed"]
    user_message_id = events[0]["user_message_id"]
    assert await message_store.has_message_id("ws1", "chat1", user_message_id)


@pytest.mark.asyncio
async def test_stop_turn_golden_wire_sequence(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _StopTranslator)
    agent = _make_agent(tmp_path, message_store, _NeverEndingAgent())

    events: list[dict] = []

    async def _consume() -> None:
        async for event in agent.run_turn(prompt="hello"):
            events.append(event)

    task = asyncio.create_task(_consume())
    for _ in range(50):
        if any(e.get("type") == "text_delta" for e in events):
            break
        await asyncio.sleep(0.01)

    assert await agent.request_stop() is True
    await task

    types = [e["type"] for e in events]
    # Stop contract (timing-sensitive middle, so assert invariants): a leading
    # durable prompt commit, status, the partial delta delivered, and the turn
    # terminates on done.
    assert types[:2] == ["prompt_committed", "status"]
    deltas = [e for e in events if e["type"] == "text_delta"]
    assert deltas and deltas[0]["text"] == "partial answer"
    assert types[-1] == "done"
    assert agent.state == ChatAgentState.IDLE


async def test_workspace_prompt_expands_for_model_but_persists_user_invocation(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _CompletingTranslator)
    path = tmp_path / '.cairnly/prompts/review.prompt.md'
    path.parent.mkdir(parents=True)
    path.write_text('Review carefully.')
    seen = []

    class CapturingAgent(_FiniteAgent):
        def run_stream_events(self, user_prompt, **kwargs):
            # A prompt sent with notices ahead of it (the time) goes out as the
            # last part of the history's last request.
            history = kwargs.get("message_history") or []
            seen.append(user_prompt if user_prompt is not None else history[-1].parts[-1].content)
            return super().run_stream_events(user_prompt, **kwargs)

    agent = _make_agent(tmp_path, message_store, CapturingAgent())
    agent.workspace = SimpleNamespace(workspace_root=tmp_path)
    events = [event async for event in agent.run_turn(prompt='/review src/main.py')]
    assert 'Review carefully.' in seen[0]
    assert 'Additional user input:\nsrc/main.py' in seen[0]
    committed = next(e for e in events if e['type'] == 'prompt_committed')
    line = await message_store.read_active_message_line(
        workspace_id='ws1', chat_id='chat1', message_id=committed['user_message_id'],
    )
    assert message_store.extract_user_prompt_content(line) == '/review src/main.py'


async def test_prompt_commit_precedes_prompt_file_expansion_failure(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_expansion(*_args):
        raise OSError('prompt discovery unavailable')

    monkeypatch.setattr(turn_seed_module, 'expand_prompt', fail_expansion)
    agent = _make_agent(tmp_path, message_store, _FiniteAgent())
    events = []
    with pytest.raises(OSError, match='prompt discovery unavailable'):
        async for event in agent.run_turn(prompt='/review'):
            events.append(event)
    assert [event['type'] for event in events] == ['prompt_committed']
