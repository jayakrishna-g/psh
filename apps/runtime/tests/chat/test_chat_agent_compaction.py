from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx2
import local_runtime.chat.turn.compaction as turn_compaction_module
import local_runtime.chat.turn.runner as turn_runner_module
import pytest
from local_runtime.chat.agent import (
    ChatAgent,
    ChatAgentState,
)
from local_runtime.chat.durable_model_request import RecoveryAborted
from local_runtime.chat.services import ChatServices
from local_runtime.chat.turn.stream_errors import ErrorAction, classify_stream_error
from local_runtime.harness.capabilities.core.capability import (
    RequestUsageEventCapability,
    ToolRetryFloorCapability,
)
from local_runtime.llm.retry_transport import (
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    make_llm_http_client,
    observe_llm_http_retries,
)
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from pydantic_ai import Agent, AgentRunResultEvent
from pydantic_ai.exceptions import UnexpectedModelBehavior
from pydantic_ai.messages import (
    FunctionToolCallEvent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    ModelResponseStreamEvent,
    RequestUsage,
    SystemPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import StreamedResponse
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.toolsets import FunctionToolset
from pydantic_ai.usage import RunUsage
from tests.agent_streams import stream_events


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


class _FakeContextCapability:
    keep = ("messages", 0)
    summarization_model = None
    token_counter = staticmethod(lambda messages: 1)
    summary_prompt = None
    compress_threshold = 0.85
    _resolved_max_tokens = 1000


class _FullHistoryContextCapability(_FakeContextCapability):
    token_counter = staticmethod(lambda messages: 777)
    compress_threshold = 0.95


class _MidHistoryContextCapability(_FakeContextCapability):
    token_counter = staticmethod(lambda messages: 600)


class _ZeroHistoryContextCapability(_FakeContextCapability):
    token_counter = staticmethod(lambda messages: 0)


class _PostTurnHighContextCapability(_FakeContextCapability):
    def __init__(self) -> None:
        self._count_calls = 0

    def token_counter(self, messages):
        self._count_calls += 1
        return 1 if self._count_calls == 1 else 900


class _PostTurnZeroAfterRotateContextCapability(_FakeContextCapability):
    def __init__(self) -> None:
        self._counts = iter([900, 900, 0])

    def token_counter(self, messages):
        try:
            return next(self._counts)
        except StopIteration:
            return 0


class _FakeSummarizationProcessor:
    def __init__(self, *args, **kwargs) -> None:
        pass

    async def __call__(self, messages):
        result = await self.process(messages)
        return result.messages

    async def process(self, messages, focus=None, *, force=False):
        compacted = [
            ModelRequest(
                parts=[
                    SystemPromptPart(
                        content=(
                            "Summary of previous conversation:\n"
                            "large prompt and final answer were compacted"
                        )
                    )
                ]
            )
        ]
        return SimpleNamespace(
            messages=compacted,
            summarized=True,
            summary="large prompt and final answer were compacted",
        )


@pytest.mark.asyncio
async def test_summary_request_uses_independent_recovery_scope(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A nested summary must not borrow the active model request's recovery state."""

    requests = 0

    async def respond(request: httpx2.Request) -> httpx2.Response:
        nonlocal requests
        requests += 1
        return httpx2.Response(503 if requests == 1 else 200, request=request)

    async def no_sleep(_delay: float) -> None:
        pass

    class HttpSummarizationProcessor(_FakeSummarizationProcessor):
        async def process(self, messages, focus=None, *, force=False):
            async with make_llm_http_client(
                wrapped_transport=httpx2.MockTransport(respond),
                sleep=no_sleep,
            ) as client:
                response = await client.post("https://provider.test/v1/chat/completions")
            assert response.status_code == 200
            return await super().process(messages, focus, force=force)

    async def unprepared_checkpoint(_request: httpx2.Request, _attempt: int) -> None:
        raise RecoveryAborted("Model request has no durable checkpoint")

    agent = ChatAgent(
        chat_id="chat1",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=MagicMock(),
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=message_store,
            chat_meta_store=ChatMetaStore(tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
        ),
    )
    agent._context_window = 1000
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", HttpSummarizationProcessor)
    parent_budget = LlmRequestAttemptBudget(before_send=unprepared_checkpoint)
    history = [ModelRequest(parts=[UserPromptPart(content="Earlier conversation")])]
    parent_retries = []

    async def observe_parent(event) -> None:
        parent_retries.append(event)

    with bind_llm_attempt_budget(parent_budget), observe_llm_http_retries(observe_parent):
        _, summary = await agent._summarize_history(_FakeContextCapability(), history)

    assert summary == (
        "Summary of previous conversation:\n"
        "large prompt and final answer were compacted"
    )
    assert requests == 2
    assert parent_budget.attempts == 0
    assert parent_retries == []


class _FakeUsage:
    input_tokens = 900
    output_tokens = 20
    total_tokens = 920


class _FakeResult:
    output = None

    def all_messages(self):
        return [
            ModelRequest(parts=[UserPromptPart(content="large prompt")]),
            ModelResponse(parts=[TextPart(content="final answer")]),
        ]

    def usage(self):
        return _FakeUsage()


class _FakeRunResultEvent:
    result = _FakeResult()


class _FakeAgent:
    def __init__(self) -> None:
        self.calls = []

    def run_stream_events(self, user_prompt, **kwargs):
        self.calls.append((user_prompt, kwargs.get("message_history")))

        async def _events():
            yield _FakeRunResultEvent()

        return aclosing(_events())


class _FakePersisted:
    service_name = "edit"
    model_name = "llm-x"
    finish_reason = "stop"
    usage = None
    message_metadata = {}


class _FakeStreamEventTranslator:
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        async for _ in events:
            pass
        yield {"type": "text_delta", "text": "final answer"}
        yield {
            "type": "usage",
            "input_tokens": 900,
            "output_tokens": 20,
            "total_tokens": 920,
        }

    def build_committed_parts(self):
        return "final answer", [{"type": "text", "text": "final answer"}]


class _LowUsageTranslator(_FakeStreamEventTranslator):
    async def stream(self, events):
        async for _ in events:
            pass
        yield {"type": "text_delta", "text": "final answer"}
        yield {"type": "usage", "input_tokens": 100, "output_tokens": 20, "total_tokens": 120}


_MODEL_TOKEN_LIMIT_ERROR = (
    "Model token limit (provider default) exceeded before any response was generated. "
    "Increase the `max_tokens` model setting, or simplify the prompt to result in a "
    "shorter response that will fit within the limit."
)


@dataclass
class _EmptyLengthStream(StreamedResponse):
    _timestamp: datetime = field(default_factory=lambda: datetime.now(UTC))

    def __post_init__(self) -> None:
        self._usage = RequestUsage(input_tokens=123, output_tokens=0)
        self.finish_reason = "length"

    async def _get_event_iterator(self) -> AsyncIterator[ModelResponseStreamEvent]:
        if False:  # pragma: no cover
            yield

    @property
    def model_name(self) -> str:
        return "length-model"

    @property
    def provider_name(self) -> str:
        return "test"

    @property
    def provider_url(self) -> None:
        return None

    @property
    def timestamp(self) -> datetime:
        return self._timestamp


class _LengthModel(TestModel):
    @asynccontextmanager
    async def request_stream(
        self,
        messages,
        model_settings,
        model_request_parameters,
        run_context=None,
    ):
        yield _EmptyLengthStream(model_request_parameters=model_request_parameters)


class _LengthThenSuccessAgent:
    def __init__(self) -> None:
        self.calls = []

    def run_stream_events(self, user_prompt, **kwargs):
        self.calls.append((user_prompt, kwargs.get("message_history")))
        history = list(kwargs.get("message_history") or [])

        async def _events():
            if len(self.calls) == 1:
                yield {"kind": "length-error"}
                return
            # Like pydantic-ai: a prompt joins the history as a new request;
            # without one, the history's last request is the one sent.
            if user_prompt is not None:
                history.append(ModelRequest(parts=[UserPromptPart(content=user_prompt)]))
            yield _LengthRunResultEvent(
                [*history, ModelResponse(parts=[TextPart(content="final answer")])]
            )

        return aclosing(_events())


class _LengthUsage:
    input_tokens = 120
    output_tokens = 8
    total_tokens = 128


class _LengthResult:
    output = None

    def __init__(self, messages) -> None:
        self._messages = messages

    def all_messages(self):
        return list(self._messages)

    def usage(self):
        return _LengthUsage()


class _LengthRunResultEvent:
    def __init__(self, messages) -> None:
        self.result = _LengthResult(messages)


class _LengthThenSuccessTranslator:
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        saw_result = False
        async for event in events:
            if isinstance(event, dict) and event.get("kind") == "length-error":
                yield {
                    "type": "usage",
                    "_request_usage": True,
                    "input_tokens": 980,
                    "output_tokens": 0,
                    "total_tokens": 980,
                    "finish_reason": "length",
                }
                yield {"type": "error", "error": "Streamed response ended without content."}
                return
            if isinstance(event, _LengthRunResultEvent):
                saw_result = True
        if saw_result:
            yield {"type": "text_delta", "text": "final answer"}
            yield {
                "type": "usage",
                "_request_usage": True,
                "input_tokens": 120,
                "output_tokens": 8,
                "total_tokens": 128,
            }

    def build_committed_parts(self):
        return "final answer", [{"type": "text", "text": "final answer"}]


class _TerminalErrorAgent:
    def run_stream_events(self, user_prompt, **kwargs):
        async def _events():
            yield {"kind": "terminal-error"}

        return aclosing(_events())


class _TerminalErrorTranslator:
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events):
        async for event in events:
            if isinstance(event, dict) and event.get("kind") == "terminal-error":
                yield {"type": "text_delta", "text": "partial answer"}
                yield {
                    "type": "error",
                    "error": "Authorization: Bearer sk-testsecret123456",
                }
                return

    def build_committed_parts(self):
        return "partial answer", [{"type": "text", "text": "partial answer"}]


def test_length_finish_reason_classifies_as_compaction() -> None:
    assert (
        classify_stream_error(
            {
                "type": "error",
                "error": "Streamed response ended without content.",
                "finish_reason": "length",
            }
        )
        == ErrorAction.COMPACT
    )
    assert (
        classify_stream_error({"type": "error", "error": _MODEL_TOKEN_LIMIT_ERROR})
        == ErrorAction.COMPACT
    )


def test_provider_internal_error_is_retried() -> None:
    # llm-proxy forwards a provider's own 500 now instead of relabelling it 502.
    assert (
        classify_stream_error({"type": "error", "status_code": 500})
        == ErrorAction.RETRY
    )


@pytest.mark.parametrize(
    ("error_type", "status"),
    [("budget_exceeded", 429), ("guardrail_blocked", 400), ("model_config_error", 500)],
)
def test_unclearable_error_types_are_terminal_whatever_their_status(
    error_type: str, status: int
) -> None:
    assert (
        classify_stream_error(
            {
                "type": "error",
                "status_code": status,
                "error_body": {"error": {"type": error_type}},
            }
        )
        == ErrorAction.TERMINAL
    )


def test_context_length_error_is_detected_in_flat_body_shape() -> None:
    """llm-proxy pre-stream errors return real statuses whose OpenAI-shaped
    body the openai SDK unwraps — the type arrives flat, not under "error"."""
    assert (
        classify_stream_error(
            {
                "type": "error",
                "status_code": 400,
                "error_body": {
                    "type": "context_length_exceeded",
                    "message": "too many tokens",
                },
            }
        )
        == ErrorAction.COMPACT
    )


def test_budget_exceeded_is_terminal_in_flat_body_shape() -> None:
    assert (
        classify_stream_error(
            {
                "type": "error",
                "status_code": 429,
                "error_body": {"type": "budget_exceeded", "message": "spent"},
            }
        )
        == ErrorAction.TERMINAL
    )


def test_plain_rate_limit_is_still_retried() -> None:
    assert (
        classify_stream_error(
            {
                "type": "error",
                "status_code": 429,
                "error_body": {"error": {"type": "rate_limit_error"}},
            }
        )
        == ErrorAction.RETRY
    )


@pytest.mark.asyncio
async def test_terminal_error_keeps_the_reply_and_notes_the_failure_for_the_model(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        turn_runner_module,
        "StreamEventTranslator",
        _TerminalErrorTranslator,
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = _TerminalErrorAgent()
    agent._model = object()
    agent._backend = object()
    agent._permissions = []
    agent._state = ChatAgentState.RUNNING

    events = [
        event
        async for event in agent._stream_turn(
            prompt="save this",
            mode="append",
            parent_message_id=None,
        )
    ]

    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "text_delta",
        "error",
    ]

    history = await message_store.read_agent_history(
        workspace_id="ws1",
        chat_id="chat1",
    )
    # The reply the user saw stays the assistant's; why the turn ended is not
    # put in the assistant's mouth.
    assert len(history) == 2
    assert isinstance(history[0], ModelRequest)
    assert isinstance(history[1], ModelResponse)
    assert history[0].parts[-1].content == "save this"
    assert [part.content for part in history[1].parts] == ["partial answer"]

    # It reaches the model as a note before the next prompt, credentials redacted.
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="again")
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    note, prompt = history[-1].parts
    assert note.content.startswith('<runtime_context kind="lifecycle" version="1">')
    assert '<info event="turn_failed">' in note.content
    assert "[redacted credential]" in note.content
    assert "sk-testsecret" not in note.content
    assert prompt.content == "again"

    ui_lines = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    turn_meta = next(line for line in ui_lines if line["kind"] == "turn_meta")
    assert turn_meta["committed_msg_id"]
    assert turn_meta["ui"]["content"] == "partial answer"
    assert "sk-testsecret" not in turn_meta["ui"]["error"]


@pytest.mark.asyncio
async def test_usage_capability_preserves_length_finish_reason_before_pydantic_error() -> None:
    agent = Agent(
        _LengthModel(),
        capabilities=[RequestUsageEventCapability()],
    )
    events = []

    with pytest.raises(UnexpectedModelBehavior, match="Model token limit"):
        async for event in stream_events(agent, "new prompt"):
            events.append(event)

    assert events == [
        {
            "type": "usage",
            "_request_usage": True,
            "input_tokens": 123,
            "output_tokens": 0,
            "total_tokens": 123,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
            "finish_reason": "length",
        }
    ]


@pytest.mark.asyncio
async def test_usage_boundary_triggers_post_turn_preemptive_compaction(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        turn_compaction_module,
        "ContextManagerCapability",
        _PostTurnHighContextCapability,
    )
    monkeypatch.setattr(
        turn_compaction_module,
        "RuntimeSummarizationProcessor",
        _FakeSummarizationProcessor,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "AgentRunResultEvent",
        _FakeRunResultEvent,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "StreamEventTranslator",
        _FakeStreamEventTranslator,
    )

    fake_agent = _FakeAgent()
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = fake_agent
    agent._model = object()
    agent._backend = MagicMock()
    agent._permissions = []
    agent._context_window = 1000
    agent._capabilities = [_PostTurnHighContextCapability()]

    local_path = tmp_path / "agent" / "inputs" / "ref_input-report.pdf"
    active_scope = SimpleNamespace(
        references=[SimpleNamespace(local_path=local_path)],
    )
    compacted_scope = SimpleNamespace(references=[])
    scratchpad = MagicMock()
    scratchpad.bind_chat = AsyncMock(side_effect=[active_scope, compacted_scope])
    agent._scratchpad = scratchpad

    scratch_ref = {
        "type": "scratch_ref",
        "scratch_type": "file",
        "ref_id": "ref_input1234",
        "token": "scratch:file:ref_input1234",
        "provider_id": "local",
        "display_name": "report.pdf",
        "target": {
            "kind": "local_content",
            "content_id": "content_input1234",
            "media_type": "application/pdf",
            "size_bytes": 1,
            "sha256": "a" * 64,
        },
        "order": 0,
    }

    await message_store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="old prompt scratch:file:ref_input1234",
        ui_meta={"scratch_refs": [scratch_ref]},
    )
    await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="old answer")])],
    )

    events = [
        event
        async for event in agent._stream_turn(
            prompt="large prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "text_delta",
        "usage",
        "committed_message",
        "context_usage",
        "compaction_started",
        "compaction",
        "compaction_finished",
        "done",
    ]
    assert events[3]["input_tokens"] == 900
    assert events[5]["source"] == "post_turn_history"
    assert events[5]["context_window"] == 1000
    assert events[6]["reason"] == "post_turn_preflight"
    assert events[7]["context_window"] == 1000
    assert events[8]["status"] == "completed"

    segments = await message_store.list_segments(chat_id="chat1")
    assert [segment.seq for segment in segments] == [0, 1]
    assert [segment.is_active for segment in segments] == [0, 1]
    assert await message_store.latest_segment_seq(chat_id="chat1") == 1
    assert segment_path(tmp_path, "ws1", "chat1", 1).exists()

    agent_history = await message_store.read_agent_history(
        workspace_id="ws1",
        chat_id="chat1",
    )
    assert len(agent_history) == 1
    assert isinstance(agent_history[0], ModelRequest)
    assert "large prompt and final answer" in agent_history[0].parts[0].content

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert [(record["role"], record["content"]) for record in records] == [
        ("user", "old prompt scratch:file:ref_input1234"),
        ("assistant", "old answer"),
        ("user", "large prompt"),
        ("assistant", "final answer"),
        (
            "system",
            "[compacted] Summary of previous conversation:\n"
            "large prompt and final answer were compacted",
        ),
    ]

    context = await message_store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["source"] == "post_turn_preflight"
    assert context["context_window"] == 1000
    assert scratchpad.bind_chat.await_count == 2
    assert scratchpad.bind_chat.await_args_list[0].args[2][0].ref_id == "ref_input1234"
    assert scratchpad.bind_chat.await_args_list[1].args[2] == []
    assert agent._backend.set_scratchpad_input_projection.call_args_list == [
        ((), {"files": [], "directories": []}),
        ((), {"files": [], "directories": []}),
    ]


@pytest.mark.asyncio
async def test_post_turn_compaction_does_not_emit_zero_context(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        turn_compaction_module,
        "ContextManagerCapability",
        _PostTurnZeroAfterRotateContextCapability,
    )
    monkeypatch.setattr(
        turn_compaction_module,
        "RuntimeSummarizationProcessor",
        _FakeSummarizationProcessor,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "AgentRunResultEvent",
        _FakeRunResultEvent,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "StreamEventTranslator",
        _FakeStreamEventTranslator,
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = _FakeAgent()
    agent._model = object()
    agent._backend = object()
    agent._permissions = []
    agent._context_window = 1000
    agent._capabilities = [_PostTurnZeroAfterRotateContextCapability()]

    events = [
        event
        async for event in agent._stream_turn(
            prompt="large prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    compaction_event = next(event for event in events if event["type"] == "compaction")
    finished_event = next(event for event in events if event["type"] == "compaction_finished")
    assert compaction_event["context_tokens_estimate"] == 1
    assert finished_event["context_tokens_estimate"] == 1

    context = await message_store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["tokens"] == 1


def _chat_agent(tmp_path: Path, message_store: MessageStore) -> ChatAgent:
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = _FakeAgent()
    agent._model = object()
    agent._backend = MagicMock()
    agent._permissions = []
    agent._context_window = 1000
    return agent


@pytest.mark.asyncio
async def test_post_turn_compacts_on_the_providers_count_when_the_recount_is_lower(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The provider counted 900 of 1,000 for the turn's request; our recount of
    # the history says almost nothing. The provider's count is the real one.
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _ZeroHistoryContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", _FakeSummarizationProcessor)
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _FakeRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _FakeStreamEventTranslator)
    agent = _chat_agent(tmp_path, message_store)
    agent._capabilities = [_ZeroHistoryContextCapability()]

    events = [
        event
        async for event in agent._stream_turn(
            prompt="large provider prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "text_delta",
        "usage",
        "committed_message",
        "context_usage",
        "compaction_started",
        "compaction",
        "compaction_finished",
        "done",
    ]
    assert events[3]["input_tokens"] == 900
    assert events[5]["source"] == "post_turn_history"
    assert events[6]["reason"] == "post_turn_preflight"
    assert events[8]["status"] == "completed"
    assert [segment.seq for segment in await message_store.list_segments(chat_id="chat1")] == [0, 1]


class _CompactsMidTurnTranslator(_FakeStreamEventTranslator):
    """A turn of two requests: the first counted 900 of 1,000, then the
    capability compacted before the second, which counted 300."""

    agent: ChatAgent

    async def stream(self, events):
        async for _ in events:
            pass
        yield {"type": "text_delta", "text": "final answer"}
        yield {"type": "usage", "_request_usage": True, "input_tokens": 900, "output_tokens": 20}
        cap = self.agent._capabilities[0]
        history = list(
            await self.agent._message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
        )
        await cap.compaction_handler(cap, history, 900, "capability_pre_request")
        yield {"type": "usage", "_request_usage": True, "input_tokens": 300, "output_tokens": 20}


@pytest.mark.asyncio
async def test_usage_counted_before_an_in_turn_compaction_does_not_compact_again(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    # The turn installs its compaction handler on the durable capability only.
    monkeypatch.setattr(turn_compaction_module, "DurableContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", _FakeSummarizationProcessor)
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _FakeRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _CompactsMidTurnTranslator)
    agent = _chat_agent(tmp_path, message_store)
    agent._capabilities = [_FakeContextCapability()]
    _CompactsMidTurnTranslator.agent = agent
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="old prompt")
    await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="old answer")])],
    )

    events = [
        event
        async for event in agent._stream_turn(
            prompt="next prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    # The in-turn compaction rotated once (its events go out on the stream
    # bus). The 900 described the history it replaced, so the turn ends
    # without a post-turn compaction, which would have rotated again.
    assert [segment.seq for segment in await message_store.list_segments(chat_id="chat1")] == [0, 1]
    assert not [event for event in events if event["type"].startswith("compaction")]
    assert [event["input_tokens"] for event in events if event["type"] == "usage"] == [900, 300]
    assert events[-1]["type"] == "done"


@pytest.mark.asyncio
async def test_successful_turn_stores_counted_segment_context_not_provider_input(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        turn_compaction_module,
        "ContextManagerCapability",
        _FullHistoryContextCapability,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "AgentRunResultEvent",
        _FakeRunResultEvent,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "StreamEventTranslator",
        _FakeStreamEventTranslator,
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = _FakeAgent()
    agent._model = object()
    agent._backend = object()
    agent._permissions = []
    agent._context_window = 10_000
    agent._capabilities = [_FullHistoryContextCapability()]

    events = [
        event
        async for event in agent._stream_turn(
            prompt="small prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "text_delta",
        "usage",
        "committed_message",
        "context_usage",
        "done",
    ]
    assert events[3]["input_tokens"] == 900
    assert events[5]["context_tokens_estimate"] == 777
    assert events[5]["context_window"] == 10_000
    assert events[5]["source"] == "post_turn_history"

    context = await message_store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["tokens"] == 777
    assert context["context_window"] == 10_000
    assert context["source"] == "post_turn_history"


@pytest.mark.asyncio
@pytest.mark.parametrize(("threshold", "compacts"), [(0.85, False), (0.5, True)])
async def test_post_turn_compaction_follows_the_configured_threshold(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
    threshold: float,
    compacts: bool,
) -> None:
    # 600 of 1,000 tokens throughout: under the default 85%, over a 50% setting.
    # The provider's count (100) stays under both.
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _MidHistoryContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", _FakeSummarizationProcessor)
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _FakeRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _LowUsageTranslator)
    agent = _chat_agent(tmp_path, message_store)
    agent._compact_threshold = threshold
    agent._capabilities = [_MidHistoryContextCapability()]

    events = [
        event
        async for event in agent._stream_turn(
            prompt="a prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    usage = next(event for event in events if event["type"] == "context_usage")
    assert usage["context_tokens_estimate"] == 600
    assert usage["compact_threshold"] == threshold
    assert usage["will_compact"] is compacts
    # Both the check before the turn and the one after it follow the setting.
    compactions = [event for event in events if event["type"] == "compaction_started"]
    assert [event["reason"] for event in compactions] == (
        ["preflight_compaction", "post_turn_preflight"] if compacts else []
    )
    segments = await message_store.list_segments(chat_id="chat1")
    assert len(segments) == (3 if compacts else 1)


@pytest.mark.asyncio
async def test_length_finish_error_compacts_and_retries_with_usage(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        turn_compaction_module,
        "ContextManagerCapability",
        _FakeContextCapability,
    )
    monkeypatch.setattr(
        turn_compaction_module,
        "RuntimeSummarizationProcessor",
        _FakeSummarizationProcessor,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "AgentRunResultEvent",
        _LengthRunResultEvent,
    )
    monkeypatch.setattr(
        turn_runner_module,
        "StreamEventTranslator",
        _LengthThenSuccessTranslator,
    )

    fake_agent = _LengthThenSuccessAgent()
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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = fake_agent
    agent._model = object()
    agent._backend = object()
    agent._permissions = []
    agent._context_window = 1000
    agent._capabilities = [_FakeContextCapability()]

    await message_store.append_user_turn(
        workspace_id="ws1",
        chat_id="chat1",
        content="old prompt",
    )
    await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="old answer")])],
    )

    events = [
        event
        async for event in agent._stream_turn(
            prompt="new prompt",
            mode="append",
            parent_message_id=None,
        )
    ]

    assert [event["type"] for event in events] == [
        "prompt_committed",
        "status",
        "usage",
        "compaction_started",
        "status",
        "compaction",
        "compaction_finished",
        "text_delta",
        "usage",
        "committed_message",
        "context_usage",
        "done",
    ]
    assert events[2]["input_tokens"] == 980
    assert events[3]["reason"] == "reactive_compaction"
    assert events[5]["context_window"] == 1000
    assert events[6]["status"] == "completed"
    assert events[8]["input_tokens"] == 120
    assert events[10]["source"] == "post_turn_history"
    assert len(fake_agent.calls) == 2

    segments = await message_store.list_segments(chat_id="chat1")
    assert [segment.seq for segment in segments] == [0, 1]
    assert [segment.is_active for segment in segments] == [0, 1]
    assert await message_store.latest_segment_seq(chat_id="chat1") == 1
    assert segment_path(tmp_path, "ws1", "chat1", 1).exists()

    context = await message_store.latest_segment_context_info(chat_id="chat1")
    assert context is not None
    assert context["tokens"] == 1
    assert context["context_window"] == 1000
    assert context["source"] == "post_turn_history"

    agent_history = await message_store.read_agent_history(
        workspace_id="ws1",
        chat_id="chat1",
    )
    # The summary and the new prompt load as one request.
    assert len(agent_history) == 2
    assert isinstance(agent_history[0], ModelRequest)
    assert "large prompt and final answer" in agent_history[0].parts[0].content
    assert agent_history[0].parts[-1].content == "new prompt"
    assert isinstance(agent_history[1], ModelResponse)

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert [(record["role"], record["content"]) for record in records] == [
        ("user", "old prompt"),
        ("assistant", "old answer"),
        (
            "system",
            "[compacted] Summary of previous conversation:\n"
            "large prompt and final answer were compacted",
        ),
        ("user", "new prompt"),
        ("assistant", "final answer"),
    ]
    assistant_usage = records[-1]["usage"]
    assert assistant_usage == {
        "input_tokens": 1100,
        "output_tokens": 8,
        "total_tokens": 1108,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
    }


@pytest.mark.asyncio
async def test_usage_capability_emits_usage_after_each_model_request() -> None:
    tools = FunctionToolset()

    @tools.tool_plain
    def get_context() -> str:
        return "tool result"

    agent = Agent(
        TestModel(),
        toolsets=[tools],
        capabilities=[RequestUsageEventCapability()],
    )

    events = [event async for event in stream_events(agent, "use the tool")]

    usage_events = [
        event for event in events if isinstance(event, dict) and event.get("type") == "usage"
    ]
    tool_call_index = next(
        index for index, event in enumerate(events) if isinstance(event, FunctionToolCallEvent)
    )
    final_index = next(
        index for index, event in enumerate(events) if isinstance(event, AgentRunResultEvent)
    )

    assert len(usage_events) == 2
    assert all(event["_request_usage"] is True for event in usage_events)
    assert usage_events[0]["input_tokens"] > 0
    assert events.index(usage_events[0]) < tool_call_index
    assert events.index(usage_events[1]) < final_index


@pytest.mark.asyncio
async def test_cache_usage_survives_tool_steps_events_and_persisted_turns(tmp_path, message_store):
    """Use real agent streaming and persistence; only the model is controlled."""
    class CacheModel(TestModel):
        @asynccontextmanager
        async def request_stream(self, *args, **kwargs):
            async with super().request_stream(*args, **kwargs) as response:
                response._usage.cache_read_tokens = 6
                response._usage.cache_write_tokens = 2
                yield response

    tools = FunctionToolset()

    @tools.tool_plain
    def get_context() -> str:
        return "tool result"

    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()
    meta_store = ChatMetaStore(tmp_path)
    agent = ChatAgent(
        chat_id="chat1",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=chat_service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=message_store,
            chat_meta_store=meta_store,
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
        ),
    )
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "cache-model"
    agent._harness_mode = "edit"
    agent._model = CacheModel()
    agent._agent = Agent(agent._model, toolsets=[tools], capabilities=[RequestUsageEventCapability()])
    agent._backend = object()
    agent._permissions = []

    totals = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0,
              "cache_read_tokens": 0, "cache_write_tokens": 0}
    for requests in (2, 1):  # First turn calls the tool; the next reuses its result.
        events = [event async for event in agent._stream_turn(prompt="use the tool", mode="append", parent_message_id=None)]
        assert not [event for event in events if event["type"] == "error"]
        usage = [event for event in events if event["type"] == "usage"]
        assert len(usage) == requests  # No duplicate aggregate event after request-level usage.
        assert [(event.get("cache_read_tokens"), event.get("cache_write_tokens")) for event in usage] == [(6, 2)] * requests
        turn = {key: sum(event[key] for event in usage) for key in totals}
        assert turn["total_tokens"] == turn["input_tokens"] + turn["output_tokens"]
        records = load_for_ui(await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"), chat_id="chat1")
        assert records[-1]["usage"] == turn
        for key in totals:
            totals[key] += turn[key]
        # Reload through a fresh metadata store, as on a Runtime restart.
        stored = ChatMetaStore(tmp_path).load(workspace_id="ws1", chat_id="chat1")
        assert vars(stored.cumulative_usage) == totals


@pytest.mark.asyncio
async def test_retry_floor_capability_wraps_toolset_retries() -> None:
    tools = FunctionToolset()
    original_retries = tools.max_retries
    capability = ToolRetryFloorCapability(retry_floor=3)
    wrapped = capability.get_wrapper_toolset(tools)
    assert wrapped is not None

    @tools.tool_plain
    def get_context() -> str:
        return "tool result"

    ctx = RunContext(deps=None, model=TestModel(), usage=RunUsage())
    wrapped_tools = await wrapped.get_tools(ctx)

    assert wrapped_tools["get_context"].max_retries == 3
    assert tools.max_retries == original_retries


@pytest.mark.asyncio
async def test_manual_compaction_rotates_history_without_a_prompt_or_model_turn(tmp_path, message_store, monkeypatch):
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    agent, _ = _make_agent(tmp_path, message_store)
    await agent._ensure_built()
    agent._capabilities = [_FakeContextCapability()]
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", _FakeSummarizationProcessor)
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="original prompt")
    await message_store.append_model_messages(
        workspace_id="ws1", chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="original answer")])],
    )
    events = [event async for event in agent.run_turn(prompt=None, mode="compact")]
    assert [event["type"] for event in events] == ["compaction_started", "compaction", "compaction_finished"]
    assert events[-1]["status"] == "completed"
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert len(history) == 1
    assert "large prompt and final answer were compacted" in str(history)
    assert agent.state == ChatAgentState.IDLE


@pytest.mark.asyncio
async def test_compaction_carries_unfinished_todos_to_the_model(tmp_path, message_store, monkeypatch):
    from local_runtime.harness.capabilities.todo.capability import RuntimeTodoCapability
    from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
    from pydantic_ai_todo import Todo
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    agent, _ = _make_agent(tmp_path, message_store)
    await agent._ensure_built()
    todos = ChatTodoStorage(
        [Todo(id="t1", content="Ship the fix", status="in_progress", active_form="Shipping")]
    )
    agent._capabilities = [_FakeContextCapability(), RuntimeTodoCapability(todos)]
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", _FakeSummarizationProcessor)
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="original prompt")
    await message_store.append_model_messages(
        workspace_id="ws1", chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="original answer")])],
    )

    events = [event async for event in agent.run_turn(prompt=None, mode="compact")]

    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert "Todo list (still in effect):\n1. [*] [t1] Ship the fix" in history[0].parts[0].content
    summary_event = next(event for event in events if event["type"] == "compaction")
    assert "Ship the fix" not in summary_event["summary"]


@pytest.mark.asyncio
async def test_manual_compaction_empty_history_is_skipped(tmp_path, message_store):
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    agent, _ = _make_agent(tmp_path, message_store)
    events = [event async for event in agent.run_turn(prompt=None, mode="compact")]
    assert events[-1]["status"] == "skipped"
    assert await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1") == []
    assert agent.state == ChatAgentState.IDLE


@pytest.mark.asyncio
async def test_manual_compaction_rejects_busy_chat(tmp_path, message_store):
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    agent, _ = _make_agent(tmp_path, message_store)
    async with agent._turn_lock:
        with pytest.raises(ValueError, match="busy"):
            _ = [event async for event in agent.run_turn(prompt=None, mode="compact")]


@pytest.mark.asyncio
async def test_manual_compaction_summary_failure_preserves_history(tmp_path, message_store, monkeypatch):
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    class FailingSummary(_FakeSummarizationProcessor):
        async def process(self, messages, **kwargs):
            raise RuntimeError("provider unavailable")

    agent, _ = _make_agent(tmp_path, message_store)
    await agent._ensure_built()
    agent._capabilities = [_FakeContextCapability()]
    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(turn_compaction_module, "RuntimeSummarizationProcessor", FailingSummary)
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="keep this history")
    before = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    with pytest.raises(RuntimeError, match="provider unavailable"):
        _ = [event async for event in agent.run_turn(prompt=None, mode="compact")]
    assert await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1") == before
    assert not agent._turn_lock.locked()
    assert not agent.is_running


# A user-configured provider can answer a failed streaming request with an
# SSE frame, which the openai SDK leaves as text on ModelHTTPError.body.
_SSE_OVERFLOW_BODY = (
    'data: {"error":{"code":"invalid_parameter_error","param":null,'
    '"message":"Range of input length should be [1, 983616]","type":"invalid_request_error"},'
    '"id":"chatcmpl-b31a1e9f-0873-4ec3-bd6a-defd48da40b1"}'
)


@pytest.mark.parametrize('event', [
    {'status_code': 400, 'error_body': {'error': {'type': 'invalid_request_error', 'message': 'Input exceeds maximum context length'}}},
    {'status_code': 400, 'error_body': {'code': 'context_length_exceeded', 'type': 'invalid_request_error'}},
    {'status_code': 413, 'error_body': {'type': 'context_length_exceeded'}},
    {'status_code': 422, 'error_body': {'message': 'Prompt is too long: 150,000 tokens > 128,000 maximum'}},
    {'status_code': 400, 'error_body': 'Context window exceeded.'},
    {'error': 'Provider error: input (150000 tokens) is longer than the model’s context length'},
    {'status_code': 400, 'error': 'Maximum context length is 8192 tokens. However, you requested 9000 tokens (8500 in your messages, 500 in the completion).'},
    {'status_code': 400, 'error_body': {'code': 'invalid_parameter_error', 'type': 'invalid_request_error', 'message': 'Range of input length should be [1, 983616]'}},
    {'status_code': 400, 'error_body': _SSE_OVERFLOW_BODY, 'error': f'status_code: 400, model_name: provider-model, body: {_SSE_OVERFLOW_BODY}'},
])
def test_provider_context_overflow_fallback_requests_compaction(event):
    assert classify_stream_error({'type': 'error', **event}) == ErrorAction.COMPACT


@pytest.mark.parametrize('event, expected', [
    ({'status_code': 400, 'error': 'max_tokens exceeds the maximum output token limit'}, ErrorAction.TERMINAL),
    ({'status_code': 400, 'error': 'Maximum context length is 8192 tokens. Requested max_tokens is 9000.'}, ErrorAction.TERMINAL),
    ({'status_code': 429, 'error': 'Token rate limit exceeded'}, ErrorAction.RETRY),
    ({'status_code': 401, 'error': 'Input exceeds maximum context length'}, ErrorAction.TERMINAL),
    ({'status_code': 500, 'error': 'Context window exceeded'}, ErrorAction.RETRY),
    ({'status_code': 400, 'error_body': {'error': {'type': 'guardrail_blocked', 'message': 'Prompt is too long'}}}, ErrorAction.TERMINAL),
    ({'status_code': 400, 'error_body': {'message': 'Invalid parameter', 'request': {'prompt': 'Context window exceeded'}}}, ErrorAction.TERMINAL),
    ({'status_code': 400, 'error_body': _SSE_OVERFLOW_BODY.replace('Range of input length should be [1, 983616]', 'Download multimodal file timed out')}, ErrorAction.TERMINAL),
])
def test_context_overflow_fallback_does_not_compact_unrelated_errors(event, expected):
    assert classify_stream_error({'type': 'error', **event}) == expected


class _TextOverflowTranslator(_LengthThenSuccessTranslator):
    async def stream(self, events):
        collected = [event async for event in events]
        if collected and isinstance(collected[0], dict):
            yield {'type': 'error', 'status_code': 400,
                   'error_body': {'type': 'invalid_request_error', 'message': 'Input exceeds maximum context length'}}
            return
        async def results():
            for event in collected:
                yield event
        async for event in super().stream(results()):
            yield event


@pytest.mark.asyncio
@pytest.mark.parametrize("repeat_overflow", [False, True])
async def test_text_overflow_runs_durable_auto_compaction_and_retries(tmp_path, message_store, monkeypatch, repeat_overflow):
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    agent, _ = _make_agent(tmp_path, message_store)
    await agent._ensure_built()
    class RepeatedOverflowAgent(_LengthThenSuccessAgent):
        def run_stream_events(self, user_prompt, **kwargs):
            self.calls.append((user_prompt, kwargs.get("message_history")))
            async def events():
                yield {"kind": "length-error"}
            return aclosing(events())

    provider = RepeatedOverflowAgent() if repeat_overflow else _LengthThenSuccessAgent()
    agent._agent = provider
    agent._capabilities = [_FakeContextCapability()]
    monkeypatch.setattr(turn_compaction_module, 'ContextManagerCapability', _FakeContextCapability)
    monkeypatch.setattr(turn_compaction_module, 'RuntimeSummarizationProcessor', _FakeSummarizationProcessor)
    monkeypatch.setattr(turn_runner_module, 'AgentRunResultEvent', _LengthRunResultEvent)
    monkeypatch.setattr(turn_runner_module, 'StreamEventTranslator', _TextOverflowTranslator)
    await message_store.append_user_turn(workspace_id='ws1', chat_id='chat1', content='old prompt')
    await message_store.append_model_messages(workspace_id='ws1', chat_id='chat1', messages=[ModelResponse(parts=[TextPart(content='old answer')])])

    events = [event async for event in agent.run_turn(prompt='new prompt')]

    assert len(provider.calls) == 2
    assert sum(event['type'] == 'compaction_started' for event in events) == 1
    assert next(event for event in events if event['type'] == 'compaction_finished')['status'] == 'completed'
    assert any(event['type'] == 'text_delta' and event['text'] == 'final answer' for event in events) is (not repeat_overflow)
    assert any(event['type'] == 'error' for event in events) is repeat_overflow
    assert await message_store.latest_segment_seq(chat_id='chat1') == 1
    assert 'Summary of previous conversation' in str(provider.calls[1][1])


@pytest.mark.asyncio
async def test_mid_turn_rebind_keeps_folders_steered_into_the_running_turn(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from local_runtime.scratchpad.schema import LocalPathTarget, ScratchRefInput

    folder = tmp_path / "steered"
    folder.mkdir()
    steered = ScratchRefInput(scratch_type="folder", ref_id="ref_steered_folder")
    reference = SimpleNamespace(
        ref_id=steered.ref_id, local_path=str(folder),
        target=LocalPathTarget(canonical_path=str(folder)),
    )
    agent = ChatAgent.__new__(ChatAgent)
    agent.chat_id = "chat1"
    agent._scratchpad = SimpleNamespace(
        bind_chat=AsyncMock(return_value=SimpleNamespace(references=[reference]))
    )
    # Compaction rebinds from saved history, which does not hold this turn's
    # steering yet; the steered folder must not read as withdrawn.
    agent._message_store = SimpleNamespace(read_active_scratch_ref_parts=AsyncMock(return_value=[]))
    agent._backend = MagicMock()
    await agent._bind_active_scratchpad_scope("ws1", unsaved_refs=[steered])
    assert agent._scratchpad.bind_chat.await_args.args[2] == [steered]
    agent._backend.set_scratchpad_input_projection.assert_called_once_with(
        files=[], directories=[str(folder)]
    )


@pytest.mark.asyncio
async def test_compaction_summarizes_how_the_previous_turn_ended(
    tmp_path: Path,
    message_store: MessageStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The previous turn's sealed results and notes go out with the next
    prompt, so the summary has to cover them or the model never learns them."""
    summarized: list[list[ModelMessage]] = []

    class _RecordingSummarizationProcessor(_FakeSummarizationProcessor):
        async def process(self, messages, focus=None, *, force=False):
            summarized.append(list(messages))
            return await super().process(messages, focus, force=force)

    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(
        turn_compaction_module, "RuntimeSummarizationProcessor", _RecordingSummarizationProcessor
    )
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _LengthRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _LengthThenSuccessTranslator)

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
    agent.workspace_id = "ws1"
    agent._user_id = "user1"
    agent._llm_id = "llm-x"
    agent._harness_mode = "edit"
    agent._agent = _LengthThenSuccessAgent()
    agent._model = object()
    agent._backend = object()
    agent._permissions = []
    agent._context_window = 1000
    agent._capabilities = [_FakeContextCapability()]

    # The user stopped the previous turn while its command ran.
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="run the tests")
    await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[
            ModelResponse(parts=[ToolCallPart(tool_name="execute", args={}, tool_call_id="call-1")]),
            ModelRequest(
                parts=[
                    ToolReturnPart(
                        tool_name="execute",
                        content="Stopped by the user after 12s, while still running.",
                        tool_call_id="call-1",
                    )
                ]
            ),
        ],
    )
    await message_store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm-x",
        ui_meta={"finish_reason": "user_stopped"},
    )

    _ = [
        event
        async for event in agent._stream_turn(
            prompt="new prompt", mode="append", parent_message_id=None
        )
    ]

    (source,) = summarized
    texts = [
        part.content
        for message in source
        for part in message.parts
        if isinstance(getattr(part, "content", None), str)
    ]
    assert any('<info event="turn_stopped">' in text for text in texts)
    assert "Stopped by the user after 12s, while still running." in texts
    # The live prompt is carried past the rotation, not summarized.
    assert "new prompt" not in texts


@pytest.mark.asyncio
async def test_in_request_compaction_keeps_the_turn_in_durable_history(tmp_path, message_store):
    """The capability compacts before the turn's first model request. The
    carried prompt must stay its own message, or the persistence boundary
    drops the first reply and leaves its tool return orphaned."""
    from local_runtime.harness.context_manager import DurableContextManagerCapability
    from pydantic_ai.messages import ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel
    from tests.chat.test_chat_agent_error_recovery import _make_agent

    calls = 0

    async def model(messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            yield {0: DeltaToolCall(name="lookup", json_args="{}", tool_call_id="call-1")}
            return
        yield "Final answer"

    capability = DurableContextManagerCapability(
        summarization_model=TestModel(), max_tokens=1000, compress_threshold=0.85,
        token_counter=lambda messages: 10 if "Earlier work" in repr(messages) else 10_000,
    )
    real_agent = Agent(FunctionModel(stream_function=model), capabilities=[capability])

    @real_agent.tool_plain
    def lookup() -> str:
        return "looked up"

    agent, _ = _make_agent(tmp_path, message_store)
    await agent._ensure_built()
    agent._agent = real_agent
    agent._model = real_agent.model
    agent._capabilities = [capability]
    agent.workspace = SimpleNamespace(get_tool_ui_info=lambda _: None)

    async def summarize(_cap, _messages, _focus=None):
        return [ModelRequest(parts=[UserPromptPart(content="Earlier work")])], "Earlier work"

    agent._summarize_history = summarize

    events = [event async for event in agent.run_turn(prompt="Look it up")]

    assert not [event for event in events if event["type"] == "error"]
    assert await message_store.latest_segment_seq(chat_id="chat1") == 1
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    parts = [part for message in history for part in message.parts]
    calls_made = [part.tool_call_id for part in parts if isinstance(part, ToolCallPart)]
    returns = [part.tool_call_id for part in parts if isinstance(part, ToolReturnPart)]
    assert calls_made == returns == ["call-1"]
    assert "Look it up" in repr(history)
    assert "Final answer" in repr(history)


def _context_capability_for_chat():
    from local_runtime.harness.context_manager import DurableContextManagerCapability

    return DurableContextManagerCapability(
        summarization_model=TestModel(), max_tokens=1_000_000, compress_threshold=0.85
    )


async def _measure(capability, overhead_text: str, provider_tokens: int) -> None:
    """One request through ``capability``'s hooks, carrying ``overhead_text`` as
    its instructions, which the provider counted at ``provider_tokens``."""
    from pydantic_ai.messages import InstructionPart
    from pydantic_ai.models import ModelRequestParameters

    request = SimpleNamespace(
        messages=[ModelRequest(parts=[UserPromptPart(content="hello")])],
        model_request_parameters=ModelRequestParameters(
            instruction_parts=[InstructionPart(content=overhead_text)]
        ),
    )
    await capability.measure_request(request)
    response = ModelResponse(
        parts=[TextPart(content="hi")], usage=RequestUsage(input_tokens=provider_tokens)
    )
    await capability.after_model_request(None, request_context=request, response=response)


@pytest.mark.asyncio
async def test_the_chat_keeps_its_measurements_across_rebuilds_of_one_model(
    tmp_path: Path, message_store: MessageStore
) -> None:
    agent = _chat_agent(tmp_path, message_store)
    backend = agent._backend
    first = _context_capability_for_chat()
    agent._apply_built_runtime(MagicMock(backend=backend, llm_id="llm-x", capabilities=[first]))
    await _measure(first, "Follow the project rules. " * 400, 4_000)
    measured = (agent._context_ledger.overhead_tokens, agent._context_ledger.calibration)
    assert measured[0] > 2_000 and measured[1] != 1.0

    rebuilt = _context_capability_for_chat()
    agent._apply_built_runtime(MagicMock(backend=backend, llm_id="llm-x", capabilities=[rebuilt]))
    assert (rebuilt.ledger.overhead_tokens, rebuilt.ledger.calibration) == measured

    other_model = _context_capability_for_chat()
    agent._apply_built_runtime(MagicMock(backend=backend, llm_id="llm-y", capabilities=[other_model]))
    assert (other_model.ledger.overhead_tokens, other_model.ledger.calibration) == (0, 1.0)


@pytest.mark.asyncio
async def test_the_post_turn_count_includes_the_instructions_and_tools(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _FakeRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _LowUsageTranslator)
    agent = _chat_agent(tmp_path, message_store)
    agent._context_window = 1_000_000
    capability = _context_capability_for_chat()
    agent._capabilities = [capability]
    [event async for event in agent._stream_turn(prompt="first", mode="append", parent_message_id=None)]
    # A request the capability measured after the chat attached it.
    await _measure(capability, "Follow the project rules. " * 400, 2_600)

    events = [
        event
        async for event in agent._stream_turn(prompt="second", mode="append", parent_message_id=None)
    ]

    usage = next(event for event in events if event["type"] == "context_usage")
    # The history is a few tokens; the request it joins carries the instructions.
    assert agent._context_ledger is capability.ledger
    assert usage["context_tokens_estimate"] >= agent._context_ledger.total(0) > 2_000


@pytest.mark.asyncio
async def test_a_restarted_chat_takes_up_its_last_measurements(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(turn_runner_module, "AgentRunResultEvent", _FakeRunResultEvent)
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _LowUsageTranslator)
    first = _chat_agent(tmp_path, message_store)
    first._context_window = 1_000_000
    capability = _context_capability_for_chat()
    first._capabilities = [capability]
    [event async for event in first._stream_turn(prompt="first", mode="append", parent_message_id=None)]
    await _measure(capability, "Follow the project rules. " * 400, 2_600)
    [event async for event in first._stream_turn(prompt="second", mode="append", parent_message_id=None)]

    kept = (await message_store.latest_segment_context_info(chat_id="chat1"))["breakdown"]
    assert kept["system_prompt"] > 2_000
    assert kept["calibration"] == first._context_ledger.calibration
    assert kept["auto_compact_tokens"] == 850_000

    # The runtime restarts: a new agent for the chat, nothing measured yet.
    restarted = _chat_agent(tmp_path, message_store)
    restarted._context_window = 1_000_000
    restarted._capabilities = [_context_capability_for_chat()]
    events = [
        event
        async for event in restarted._stream_turn(prompt="third", mode="append", parent_message_id=None)
    ]

    ledger = restarted._context_ledger
    assert (ledger.overhead_tokens, ledger.calibration) == (
        first._context_ledger.overhead_tokens,
        first._context_ledger.calibration,
    )
    usage = next(event for event in events if event["type"] == "context_usage")
    assert usage["context_tokens_estimate"] >= ledger.total(0) > 2_000
