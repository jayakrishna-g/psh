from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import aclosing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx2
import local_runtime.chat.turn.compaction as turn_compaction_module
import local_runtime.chat.turn.recovery as turn_recovery_module
import local_runtime.chat.turn.runner as turn_runner_module
import local_runtime.chat.turn.stream_errors as turn_stream_errors_module
import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
from local_runtime.chat.turn.stream_errors import (
    emit_llm_retry_status,
    llm_retry_status_payload,
    stream_event_prevents_replay,
)
from local_runtime.llm.retry_transport import (
    LlmHttpRetryEvent,
    LlmHttpRetryExhaustedEvent,
    make_llm_http_client,
)
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)


@pytest.mark.parametrize(
    "event",
    [
        {"type": "text_delta", "text": "partial"},
        {"type": "reasoning_delta", "text": "thinking"},
        {"type": "tool_call", "name": "write_file"},
        {"type": "tool_call_args_delta", "arguments": "{}"},
        {"type": "tool_result", "output": "done"},
        {"type": "usage", "input_tokens": 1},
        {"type": "status", "status": "running_local_tools"},
    ],
)
def test_user_visible_or_tool_events_prevent_whole_turn_replay(event: dict) -> None:
    assert stream_event_prevents_replay(event) is True


@pytest.mark.parametrize(
    "event",
    [
        {"type": "status", "status": "requesting_completion"},
        {"type": "status", "status": "llm_retrying"},
        {"type": "error", "status_code": 503},
        {"type": "prompt_committed"},
    ],
)
def test_pre_output_control_events_still_allow_one_safe_retry(event: dict) -> None:
    assert stream_event_prevents_replay(event) is False


@pytest.mark.asyncio
async def test_llm_retry_status_is_numbered_and_published_live(monkeypatch) -> None:
    published: list[tuple[str, dict]] = []

    async def capture(event_type: str, payload: dict) -> None:
        published.append((event_type, payload))

    monkeypatch.setattr(turn_stream_errors_module, "emit_stream_event", capture)
    retry = LlmHttpRetryEvent(
        retry_number=1,
        max_retries=4,
        wait_seconds=1.2345,
        reason="http_503",
    )

    await emit_llm_retry_status(retry)

    expected = {
        "status": "llm_retrying",
        "message": "Model temporarily unavailable — retrying 1/4…",
        "retry_attempt": 1,
        "max_retries": 4,
        "wait_seconds": 1.234,
    }
    assert llm_retry_status_payload(retry) == expected
    assert published == [("status", expected)]


@pytest.mark.asyncio
async def test_llm_retry_exhaustion_is_published_explicitly(monkeypatch) -> None:
    published: list[tuple[str, dict]] = []

    async def capture(event_type: str, payload: dict) -> None:
        published.append((event_type, payload))

    monkeypatch.setattr(turn_stream_errors_module, "emit_stream_event", capture)
    exhausted = LlmHttpRetryExhaustedEvent(
        total_attempts=5,
        max_retries=4,
        reason="ConnectError",
    )

    await emit_llm_retry_status(exhausted)

    expected = {
        "status": "llm_retry_exhausted",
        "message": "Unable to reach the model after 5 attempts.",
        "retry_attempt": 4,
        "max_retries": 4,
        "wait_seconds": 0.0,
    }
    assert llm_retry_status_payload(exhausted) == expected
    assert published == [("status", expected)]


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


class _RetryPersisted:
    service_name = "edit"
    model_name = "llm-x"
    finish_reason = "error"
    usage = None
    message_metadata: dict = {}


class _TransportErrorTranslator:
    def __init__(self, _mode: str) -> None:
        self.persisted = _RetryPersisted()

    async def stream(self, events):
        try:
            async for _event in events:
                pass
        except httpx2.ConnectError as exc:
            yield {
                "type": "error",
                "error": str(exc),
                "error_type": exc.__class__.__name__,
            }

    def build_committed_parts(self):
        return "", []


class _AlwaysUnavailableAgent:
    def __init__(self) -> None:
        self.run_calls = 0
        self.provider_calls = 0

    def run_stream_events(self, _user_prompt, **_kwargs):
        self.run_calls += 1

        async def events():
            async def handler(request: httpx2.Request) -> httpx2.Response:
                self.provider_calls += 1
                raise httpx2.ConnectError("provider unavailable", request=request)

            async def no_sleep(_delay: float) -> None:
                return None

            async with make_llm_http_client(
                wrapped_transport=httpx2.MockTransport(handler),
                sleep=no_sleep,
            ) as client:
                await client.post("https://provider.test/v1/chat/completions", json={})
            if False:  # pragma: no cover - keeps this an async generator
                yield None

        return aclosing(events())


class _PartialReadTimeoutAgent:
    def __init__(self) -> None:
        self.run_calls = 0

    def run_stream_events(self, _user_prompt, **_kwargs):
        self.run_calls += 1

        async def events():
            yield {"kind": "partial"}
            request = httpx2.Request("POST", "https://provider.test/v1/chat/completions")
            raise httpx2.ReadTimeout("model stream became idle", request=request)

        return aclosing(events())


class _PartialReadTimeoutTranslator:
    def __init__(self, _mode: str) -> None:
        self.persisted = _RetryPersisted()

    async def stream(self, events):
        try:
            async for event in events:
                if event.get("kind") == "partial":
                    yield {"type": "text_delta", "text": "partial answer"}
        except httpx2.ReadTimeout as exc:
            yield {
                "type": "error",
                "error": str(exc),
                "error_type": exc.__class__.__name__,
            }

    def build_committed_parts(self):
        return "partial answer", [{"type": "text", "text": "partial answer"}]


@pytest.mark.asyncio
async def test_midstream_read_timeout_ends_turn_without_replaying_partial_output(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _PartialReadTimeoutTranslator)
    fake_agent = _PartialReadTimeoutAgent()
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
        self._harness_mode = "edit"
        self._agent = fake_agent
        self._model = object()
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = []

    agent._build = fake_build.__get__(agent, ChatAgent)

    events = [event async for event in agent.run_turn(prompt="hello")]

    assert fake_agent.run_calls == 1
    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "text_delta",
        "error",
    ]
    assert agent.state is ChatAgentState.IDLE
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assistant = [record for record in records if record["role"] == "assistant"][-1]
    assert assistant["content"] == "partial answer"
    assert assistant["finish_reason"] == "error"


@pytest.mark.asyncio
async def test_transport_exhaustion_does_not_reset_the_five_attempt_budget(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    published: list[tuple[str, dict]] = []

    async def capture(event_type: str, payload: dict) -> None:
        published.append((event_type, payload))

    monkeypatch.setattr(turn_stream_errors_module, "emit_stream_event", capture)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _TransportErrorTranslator)
    fake_agent = _AlwaysUnavailableAgent()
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
        self._harness_mode = "edit"
        self._agent = fake_agent
        self._model = object()
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = []

    agent._build = fake_build.__get__(agent, ChatAgent)

    events = [event async for event in agent.run_turn(prompt="hello")]

    assert fake_agent.provider_calls == 5
    assert fake_agent.run_calls == 1
    assert [payload["status"] for event_type, payload in published if event_type == "status"] == [
        "llm_retrying",
        "llm_retrying",
        "llm_retrying",
        "llm_retrying",
        "llm_retry_exhausted",
    ]
    assert sum(event["type"] == "error" for event in events) == 1
    assert not any(event.get("type") == "status" and event.get("status") == "retrying" for event in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("exhausted", [False, True, "cancel"])
async def test_request_recovery_preserves_tool_work_in_durable_history(
    tmp_path,
    message_store,
    monkeypatch,
    exhausted,
):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from pydantic_ai import Agent
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    calls = 0
    writes = []

    async def model(messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            yield "Before tool"
            yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="saved-file")}
        elif calls == 2 or exhausted:
            yield "discard this attempt"
            raise httpx2.ReadTimeout("model stopped responding")
        else:
            yield "Recovered"

    real_agent = Agent(FunctionModel(stream_function=model))

    @real_agent.tool_plain
    def write_file() -> str:
        writes.append("write")
        (tmp_path / "result.txt").write_text("saved")
        return "file saved"

    async def no_sleep(_):
        if exhausted == "cancel":
            import asyncio

            agent._stop_requested = True
            raise asyncio.CancelledError()

    monkeypatch.setattr(
        turn_recovery_module, "ModelRequestRecovery", lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw)
    )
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

    async def build(self):
        self.workspace_id = "ws1"
        self._user_id = "user1"
        self._llm_id = "llm-x"
        self._harness_mode = "edit"
        self._agent = real_agent
        self._model = object()
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = []

    agent._build = build.__get__(agent, ChatAgent)
    events = [e async for e in agent.run_turn(prompt="Write a file")]
    assert writes == ["write"]
    assert (tmp_path / "result.txt").read_text() == "saved"
    assert calls == (2 if exhausted == "cancel" else 6 if exhausted else 3)
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "file saved" in repr(history)
    assert "discard this attempt" not in repr(history)
    assert any(e["type"] == "model_request_reset" for e in events)
    if not exhausted:
        ui = load_for_ui(
            await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
            chat_id="chat1",
        )
        assert "discard this attempt" not in repr(ui)
        assert "Recovered" in repr(ui)


@pytest.mark.asyncio
async def test_retried_request_follows_its_own_compaction(tmp_path, message_store, monkeypatch):
    """A retry restores the pre-compaction messages, so the capability
    compacts again after the checkpoint was prepared."""
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.harness.context_manager import DurableContextManagerCapability
    from local_runtime.persistence.chat.request_recovery import RecoveryStore
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models.function import FunctionModel
    from pydantic_ai.models.test import TestModel

    async def no_sleep(_):
        pass

    monkeypatch.setattr(
        turn_recovery_module, "ModelRequestRecovery", lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw)
    )
    store = RecoveryStore(tmp_path)
    sends = 0

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200))
    ) as client:

        async def model(messages, info):
            nonlocal sends
            await client.post("https://model.invalid/v1/chat")
            sends += 1
            if sends == 1:
                yield "discard this attempt"
                raise ModelHTTPError(503, "llm-x", {"error": "temporarily unavailable"})
            yield "Recovered"

        capability = DurableContextManagerCapability(
            summarization_model=TestModel(),
            max_tokens=1000,
            compress_threshold=0.85,
            token_counter=lambda messages: 10 if "Summary of the work" in repr(messages) else 10_000,
        )
        real_agent = Agent(FunctionModel(stream_function=model), capabilities=[capability])
        service = MagicMock()
        service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
        service.update_chat = AsyncMock()
        agent = ChatAgent(
            chat_id="chat1",
            services=ChatServices(
                chat_store=MagicMock(),
                chat_service=service,
                workspace_store=MagicMock(),
                workspace_registry=MagicMock(),
                message_store=message_store,
                chat_meta_store=ChatMetaStore(tmp_path),
                auth=MagicMock(),
                gateway_url="http://localhost:1234",
                session_factory=MagicMock(),
                recovery_store=store,
                recovery_owner="runtime",
            ),
        )

        async def summarize(_cap, _messages, _focus=None):
            summary = "Summary of the work so far."
            return [ModelRequest(parts=[UserPromptPart(content=summary)])], summary

        agent._summarize_history = summarize

        async def build(self):
            self.workspace_id = "ws1"
            self._user_id = "user1"
            self._llm_id = "llm-x"
            self._llm_is_user_configured = False
            self.workspace = SimpleNamespace(get_tool_ui_info=lambda _: None)
            self._harness_mode = "edit"
            self._agent = real_agent
            self._model = real_agent.model
            self._backend = object()
            self._permissions = []
            self._context_window = 1000
            self._capabilities = [capability]

        agent._build = build.__get__(agent, ChatAgent)
        events = [event async for event in agent.run_turn(prompt="Long task")]

    assert not [event for event in events if event["type"] == "error"]
    assert sends == 2
    assert (await store.get("chat1")).state == "completed"
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "Recovered" in repr(history)
    assert "discard this attempt" not in repr(history)


@pytest.mark.asyncio
@pytest.mark.parametrize("incognito", [False, True])
@pytest.mark.parametrize(
    "source,target,stop,alternate_fails,user_configured,fallback_enabled",
    [
        ("psh-coding", "psh-work", False, False, False, True),
        ("psh-work", "psh-coding", False, False, False, True),
        ("psh-coding", "psh-work", True, False, False, True),
        ("psh-coding", "psh-work", False, True, False, True),
        ("psh-coding", "psh-work", False, False, True, True),
        ("custom-model", "psh-work", False, False, True, True),
        ("psh-coding", "psh-work", False, False, False, False),
        ("psh-coding", "other-gateway", False, False, False, True),
    ],
)
async def test_exhausted_gateway_request_switches_and_continues_without_repeating_tool(
    tmp_path,
    message_store,
    monkeypatch,
    source,
    target,
    stop,
    alternate_fails,
    user_configured,
    fallback_enabled,
    incognito,
):
    import hashlib

    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.composer import normalize_composer_preferences
    from local_runtime.persistence.chat.request_recovery import RecoveryStore
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    chat = SimpleNamespace(
        status="active",
        extra={},
        metadata={
            "composer_preferences": normalize_composer_preferences(
                {"llm_id": source, "incognito": incognito}
            ).model_dump(mode="json")
        },
    )

    async def update(chat_id, user_id, **kwargs):
        if "composer_preferences" in kwargs:
            chat.metadata["composer_preferences"] = kwargs["composer_preferences"].model_dump(mode="json")
        return chat

    async def no_sleep(_):
        pass

    monkeypatch.setattr(
        turn_recovery_module, "ModelRequestRecovery", lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw)
    )
    service = SimpleNamespace(get_chat=AsyncMock(return_value=chat), update_chat=update)
    sends = {source: 0, target: 0}
    writes = []
    conversation_headers = []
    store = RecoveryStore(tmp_path)
    await store.set_fallback_enabled(fallback_enabled)
    await store.update_settings(fallback_models=[source, target])
    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200))
    ) as client:
        agent = ChatAgent(
            chat_id="chat1",
            services=ChatServices(
                chat_store=MagicMock(),
                chat_service=service,
                workspace_store=MagicMock(),
                workspace_registry=MagicMock(),
                message_store=message_store,
                chat_meta_store=ChatMetaStore(tmp_path),
                auth=MagicMock(),
                gateway_url="http://localhost:1234",
                session_factory=MagicMock(),
                recovery_store=store,
                recovery_owner="runtime",
            ),
        )

        async def build(self):
            selected = chat.metadata["composer_preferences"]["llm_id"]

            async def model(messages, info):
                conversation_headers.append(
                    (info.model_settings or {}).get("extra_headers", {}).get("X-psh-Conversation")
                )
                await client.post("https://model.invalid/v1/chat")
                sends[selected] += 1
                if selected == source:
                    if sends[selected] == 1:
                        yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="saved-file")}
                        return
                    yield "discard failed text"
                    raise ModelHTTPError(503, selected, {"error": "temporarily unavailable"})
                assert "file saved" in repr(messages)
                if alternate_fails:
                    raise ModelHTTPError(503, selected, {"error": "unavailable"})
                yield "Continued on fallback"

            real_agent = Agent(FunctionModel(stream_function=model))

            @real_agent.tool_plain
            def write_file() -> str:
                writes.append("write")
                return "file saved"

            self.workspace_id = "ws1"
            self._user_id = "user1"
            self._composer_prefs = normalize_composer_preferences(chat.metadata["composer_preferences"])
            self._llm_id = selected
            self._llm_is_user_configured = user_configured
            self.workspace = SimpleNamespace(
                get_tool_ui_info=lambda _: None,
                llm_registry=SimpleNamespace(
                    is_available_fallback=AsyncMock(return_value=True),
                    list_models=AsyncMock(return_value=[{"id": target, "supports_reasoning": False}]),
                ),
            )
            self._harness_mode = "edit"
            self._agent = real_agent
            self._model = real_agent.model
            self._backend = object()
            self._permissions = []
            self._context_window = 1000
            self._capabilities = []

        agent._build = build.__get__(agent, ChatAgent)
        events = []
        async for event in agent.run_turn(prompt="Write a file"):
            events.append(event)
            if event.get("status") == "switching_model":
                agent.invalidate()  # Refresh must preserve fallback, including Stop.
            if stop and event.get("status") == "switching_model":
                await agent.request_stop()
    expected_conversation = None if user_configured or incognito else hashlib.sha256(b"chat1").hexdigest()[:32]
    assert conversation_headers and all(value == expected_conversation for value in conversation_headers)
    if user_configured:
        assert sends == {source: 2, target: 0}
        assert writes == ["write"]
        assert any(event["type"] == "error" for event in events)
        assert not any(
            event.get("status") in {"switching_model", "llm_retrying", "waiting_for_connection"} for event in events
        )
        assert chat.metadata["composer_preferences"]["llm_id"] == source
        assert await store.get("chat1") is None
        return
    if not fallback_enabled:
        assert sends == {source: 6, target: 0}
        assert writes == ["write"]
        assert any(event["type"] == "error" for event in events)
        assert not any(event.get("status") == "switching_model" for event in events)
        assert chat.metadata["composer_preferences"]["llm_id"] == source
        assert (await store.get("chat1")).state == "failed"
        return
    assert sends == {source: 6, target: 0 if stop else 5 if alternate_fails else 1}
    assert writes == ["write"]
    assert any(event["type"] == "error" for event in events) is alternate_fails
    completed_switches = [event for event in events if event.get("status") == "model_switched"]
    assert len(completed_switches) == (0 if stop else 1)
    history = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert sum(line.get("kind") == "model_switch" for line in history) == (0 if stop else 1)
    switches = [event for event in events if event.get("status") == "switching_model"]
    assert [event["wait_seconds"] for event in switches] == ([5] if stop else [5, 4, 3, 2, 1])
    assert chat.metadata["composer_preferences"]["llm_id"] == target
    assert (await store.get("chat1")).state == ("cancelled" if stop else "failed" if alternate_fails else "completed")


_FALLBACK_SOURCE, _FALLBACK_TARGET = "psh-coding", "psh-work"
_FALLBACK_SUMMARY = "Wrote the file; continue the task."


def _fallback_chat() -> SimpleNamespace:
    from local_runtime.composer import normalize_composer_preferences

    return SimpleNamespace(
        status="active",
        extra={},
        metadata={
            "composer_preferences": normalize_composer_preferences({"llm_id": _FALLBACK_SOURCE}).model_dump(mode="json")
        },
    )


def _fallback_turn_agent(tmp_path, message_store, store, chat, *, owner, model, writes, compacts=True):
    """A ChatAgent whose build follows the chat's selected model, as a model
    fallback does. ``model(selected)`` returns that model's stream function.
    The fallback target has a 1000-token window, so the checkpoint's tool
    result (standing in for a large one) makes its turn compact."""
    from local_runtime.composer import normalize_composer_preferences
    from local_runtime.harness.context_manager import DurableContextManagerCapability
    from pydantic_ai import Agent
    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models.function import FunctionModel
    from pydantic_ai.models.test import TestModel

    async def update(chat_id, user_id, **kwargs):
        if "composer_preferences" in kwargs:
            chat.metadata["composer_preferences"] = kwargs["composer_preferences"].model_dump(mode="json")
        return chat

    agent = ChatAgent(
        chat_id="chat1",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=SimpleNamespace(get_chat=AsyncMock(return_value=chat), update_chat=update),
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=message_store,
            chat_meta_store=ChatMetaStore(tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            recovery_store=store,
            recovery_owner=owner,
        ),
    )

    async def summarize(_cap, messages, _focus=None):
        summary = _FALLBACK_SUMMARY
        if "Continued on fallback" in repr(messages):
            # The final recount includes completed tool results again. Its
            # post-turn summary must preserve the request and final answer.
            summary += " User requested: Write a file. Continued on fallback."
        return [ModelRequest(parts=[UserPromptPart(content=summary)])], summary

    def window_tokens(messages) -> int:
        return 10_000 if compacts and "file saved" in repr(messages) else 10

    async def build(self):
        selected = chat.metadata["composer_preferences"]["llm_id"]
        capabilities = []
        if selected == _FALLBACK_TARGET:
            capabilities.append(
                DurableContextManagerCapability(
                    summarization_model=TestModel(),
                    max_tokens=1000,
                    compress_threshold=0.85,
                    token_counter=window_tokens,
                )
            )
        real_agent = Agent(FunctionModel(stream_function=model(selected)), capabilities=capabilities)

        @real_agent.tool_plain
        def write_file() -> str:
            writes.append("write")
            return "file saved"

        self.workspace_id = "ws1"
        self._user_id = "user1"
        self._composer_prefs = normalize_composer_preferences(chat.metadata["composer_preferences"])
        self._llm_id = selected
        self._llm_is_user_configured = False
        self.workspace = SimpleNamespace(
            get_tool_ui_info=lambda _: None,
            llm_registry=SimpleNamespace(
                is_available_fallback=AsyncMock(return_value=True),
                list_models=AsyncMock(return_value=[{"id": _FALLBACK_TARGET, "supports_reasoning": False}]),
            ),
        )
        self._harness_mode = "edit"
        self._agent = real_agent
        self._model = real_agent.model
        self._backend = object()
        self._permissions = []
        self._context_window = 1000
        self._capabilities = capabilities

    agent._build = build.__get__(agent, ChatAgent)
    agent._summarize_history = summarize
    return agent


async def _write_elsewhere(message_store) -> None:
    await message_store.append_plan_saved(
        workspace_id="ws1",
        chat_id="chat1",
        slug="other",
        name="Other",
        content="Written elsewhere",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "compacts,foreign_write",
    [
        (True, None),
        (True, "countdown"),
        (False, "countdown"),
        (True, "racing"),
    ],
)
async def test_fallback_follows_its_own_compaction_but_not_other_history_writes(
    tmp_path,
    message_store,
    monkeypatch,
    compacts,
    foreign_write,
):
    """The fallback model has a smaller window, so the turn compacts before its
    first fallback request. That rotation is the turn's own write. A write by
    anyone else must still abort recovery: one made while the switch is
    pending, or one issued while the rotation holds the chat lock."""
    import asyncio

    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.persistence.chat.request_recovery import RecoveryStore, history_revision
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.function import DeltaToolCall

    async def no_sleep(_):
        pass

    monkeypatch.setattr(
        turn_recovery_module, "ModelRequestRecovery", lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw)
    )
    racing: list[asyncio.Task] = []
    loop = asyncio.get_running_loop()
    if foreign_write == "racing":

        def fingerprint(lines, **kwargs):
            if not racing:  # The rotation holds the chat lock.
                loop.call_soon_threadsafe(lambda: racing.append(asyncio.create_task(_write_elsewhere(message_store))))
            return history_revision(lines, **kwargs)

        monkeypatch.setattr(turn_compaction_module, "history_revision", fingerprint)
    sends = {_FALLBACK_SOURCE: 0, _FALLBACK_TARGET: 0}
    seen_by_target = []
    writes = []
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=[_FALLBACK_TARGET])

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200))
    ) as client:

        def model(selected):
            async def stream(messages, info):
                if racing:
                    await racing[0]  # Landed once the rotation released the lock.
                await client.post("https://model.invalid/v1/chat")
                sends[selected] += 1
                if selected == _FALLBACK_SOURCE:
                    if sends[selected] == 1:
                        yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="saved-file")}
                        return
                    raise ModelHTTPError(503, selected, {"error": "temporarily unavailable"})
                seen_by_target.append(repr(messages))
                yield "Continued on fallback"

            return stream

        agent = _fallback_turn_agent(
            tmp_path,
            message_store,
            store,
            _fallback_chat(),
            owner="runtime",
            model=model,
            writes=writes,
            compacts=compacts,
        )
        events = []
        async for event in agent.run_turn(prompt="Write a file"):
            events.append(event)
            if foreign_write == "countdown" and event.get("status") == "switching_model" and event["wait_seconds"] == 5:
                await _write_elsewhere(message_store)

    errors = [event for event in events if event["type"] == "error"]
    history = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    assert writes == ["write"]
    assert sends[_FALLBACK_SOURCE] == 6
    assert sum(line.get("kind") == "model_switch" for line in history) == 1
    if foreign_write:
        assert sends[_FALLBACK_TARGET] == 0
        assert errors
        assert (await store.get("chat1")).state == "superseded"
        return
    assert not errors, errors
    assert sends[_FALLBACK_TARGET] == 1
    assert "Wrote the file" in seen_by_target[0]
    assert "Write a file" in seen_by_target[0]
    # Capability events go to the bound stream; the iterator yields the
    # final-history compaction after the successful model response.
    assert [event["reason"] for event in events if event["type"] == "compaction_started"] == [
        "post_turn_preflight",
    ]
    assert sum(line.get("kind") == "compaction" for line in history) == 2
    assert (await store.get("chat1")).state == "completed"
    agent_history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "Continued on fallback" in repr(agent_history)
    assert "Write a file" in repr(agent_history)


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_revision", [False, True])
async def test_restart_resumes_a_fallback_request_after_its_own_compaction(
    tmp_path, message_store, monkeypatch, legacy_revision
):
    """The runtime dies with the fallback request in flight, after its
    compaction moved the checkpoint. That rebase is durable, so the next
    runtime resumes the same request; its stored pre-compaction messages
    simply compact again."""
    import asyncio

    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.persistence.chat.request_recovery import RecoveryStore, conversation_revision
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.function import DeltaToolCall

    async def no_sleep(_):
        pass

    monkeypatch.setattr(
        turn_recovery_module, "ModelRequestRecovery", lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw)
    )
    sends = {_FALLBACK_SOURCE: 0, _FALLBACK_TARGET: 0}
    writes = []
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=[_FALLBACK_TARGET])
    chat = _fallback_chat()
    in_flight = asyncio.Event()
    hang = [True]

    async def http(request):
        if request.url.path.endswith(_FALLBACK_TARGET) and hang[0]:
            in_flight.set()
            await asyncio.Event().wait()
        return httpx2.Response(200)

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(http)) as client:

        def model(selected):
            async def stream(messages, info):
                await client.post(f"https://model.invalid/{selected}")
                sends[selected] += 1
                if selected == _FALLBACK_SOURCE:
                    if sends[selected] == 1:
                        yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="saved-file")}
                        return
                    raise ModelHTTPError(503, selected, {"error": "temporarily unavailable"})
                yield "Continued on fallback"

            return stream

        first = _fallback_turn_agent(
            tmp_path, message_store, store, chat, owner="runtime-1", model=model, writes=writes
        )

        async def consume():
            return [event async for event in first.run_turn(prompt="Write a file")]

        task = asyncio.create_task(consume())
        await asyncio.wait_for(in_flight.wait(), 60)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        saved = await store.get("chat1")
        assert saved.llm_id == _FALLBACK_TARGET
        assert saved.history_revision == await conversation_revision(message_store, "ws1", "chat1")
        if legacy_revision:
            from local_runtime.persistence.chat.request_recovery import (
                _legacy_conversation_revision,
            )

            saved = await store.update(
                "chat1",
                saved.request_id,
                history_revision=await _legacy_conversation_revision(message_store, "ws1", "chat1"),
            )
        await store.reconcile_startup()
        claimed = await store.claim("chat1", saved.request_id, "runtime-2")
        assert claimed is not None
        hang[0] = False
        second = _fallback_turn_agent(
            tmp_path, message_store, store, chat, owner="runtime-2", model=model, writes=writes
        )
        events = [event async for event in second.run_turn(prompt=None, resume_model_request=claimed)]

    assert not [event for event in events if event["type"] == "error"]
    assert writes == ["write"]
    assert sends == {_FALLBACK_SOURCE: 6, _FALLBACK_TARGET: 1}
    assert (await store.get("chat1")).state == "completed"
    history = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    # Capability events go to the bound stream; the iterator yields the
    # final-history compaction after the successful model response.
    assert [event["reason"] for event in events if event["type"] == "compaction_started"] == [
        "post_turn_preflight",
    ]
    # One rotation before the crash, one while resuming, one after completion.
    assert sum(line.get("kind") == "compaction" for line in history) == 3
    agent_history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "Continued on fallback" in repr(agent_history)
    assert "Write a file" in repr(agent_history)


@pytest.mark.asyncio
@pytest.mark.parametrize("custom_provider", [False, True])
async def test_runtime_restart_resumes_same_turn_after_tool_without_ui_or_reexecution(
    tmp_path, message_store, custom_provider
):
    import asyncio

    from local_runtime.llm.retry_transport import make_llm_http_client
    from local_runtime.persistence.chat.request_recovery import RecoveryStore
    from pydantic_ai import Agent
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    store = RecoveryStore(tmp_path)
    entered_second = asyncio.Event()
    calls = 0
    writes = []

    async def http_handler(request):
        nonlocal calls
        calls += 1
        if calls == 2:
            entered_second.set()
            await asyncio.Event().wait()
        return httpx2.Response(200)

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(http_handler)) as client:

        async def model(messages, info):
            await client.post("https://model.invalid/v1/chat")
            if calls == 1:
                yield "Before tool"
                yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="saved-file")}
            else:
                assert "file saved" in repr(messages)
                yield "Recovered after restart"

        def make_agent(owner):
            real_agent = Agent(FunctionModel(stream_function=model))

            @real_agent.tool_plain
            def write_file() -> str:
                writes.append("write")
                return "file saved"

            service = MagicMock()
            service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
            service.update_chat = AsyncMock()
            agent = ChatAgent(
                chat_id="chat1",
                services=ChatServices(
                    chat_store=MagicMock(),
                    chat_service=service,
                    workspace_store=MagicMock(),
                    workspace_registry=MagicMock(),
                    message_store=message_store,
                    chat_meta_store=ChatMetaStore(tmp_path),
                    auth=MagicMock(),
                    gateway_url="http://localhost:1234",
                    session_factory=MagicMock(),
                    recovery_store=store,
                    recovery_owner=owner,
                ),
            )

            async def build(self):
                self.workspace_id = "ws1"
                self._user_id = "user1"
                self._llm_id = "llm-x"
                self._llm_is_user_configured = custom_provider
                self._custom_recovery_fingerprint = "fingerprint" if custom_provider else None
                self.workspace = SimpleNamespace(
                    get_tool_ui_info=lambda _: None,
                    llm_registry=SimpleNamespace(custom_recovery_fingerprint=AsyncMock(return_value="fingerprint")),
                )
                self._harness_mode = "edit"
                self._agent = real_agent
                self._model = object()
                self._backend = object()
                self._permissions = []
                self._context_window = 1000
                self._capabilities = []

            agent._build = build.__get__(agent, ChatAgent)
            return agent

        first = make_agent("runtime-1")

        async def consume():
            return [e async for e in first.run_turn(prompt="Write a file")]

        task = asyncio.create_task(consume())
        await asyncio.wait_for(entered_second.wait(), 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await store.reconcile_startup()
        saved = await store.get("chat1")
        assert saved.attempts == 1
        assert saved.recoverable
        claimed = await store.claim("chat1", saved.request_id, "runtime-2")
        second = make_agent("runtime-2")
        events = [e async for e in second.run_turn(prompt=None, resume_model_request=claimed)]
    assert writes == ["write"]
    assert calls == 3
    assert (await store.get("chat1")).state == "completed"
    assert not [e for e in events if e["type"] == "error"]
    assert any(e["type"] == "model_request_reset" and "Before tool" in e["content"] for e in events)
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "Recovered after restart" in repr(history)
    assert "file saved" in repr(history)
