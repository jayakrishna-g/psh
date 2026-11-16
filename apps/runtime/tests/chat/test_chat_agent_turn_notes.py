"""A stopped turn is saved as it stood, and the next turn is told about it.

These run a real pydantic-ai agent (``FunctionModel``) through ``ChatAgent``,
so the history the model receives is the one pydantic-ai actually builds.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock
from xml.etree import ElementTree as ET

import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.services import ChatServices
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import DeltaToolCall, FunctionModel


def _events(text: str) -> list[str]:
    """The events of a runtime-context block the runtime added; [] otherwise."""
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return []
    if root.tag != "runtime_context":
        return []
    return [element.get("event") or element.tag for element in root]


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


def _chat_agent(tmp_path: Path, message_store: MessageStore, model_agent: Agent) -> ChatAgent:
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
        self._llm_id = "llm-a"
        self._harness_mode = "edit"
        self._agent = model_agent
        self._model = object()
        self._backend = object()
        self._permissions = []
        self._context_window = 100_000
        self._capabilities = []

    agent._build = build.__get__(agent, ChatAgent)
    return agent


async def _stop_when(
    agent: ChatAgent,
    prompt: str,
    ready: Callable[[list[dict[str, Any]]], bool],
    *,
    by_user: bool = True,
) -> list[dict[str, Any]]:
    """Run a turn and stop it once ``ready(events)`` holds."""
    events: list[dict[str, Any]] = []

    async def consume() -> None:
        async for event in agent.run_turn(prompt=prompt):
            events.append(event)

    task = asyncio.create_task(consume())
    for _ in range(200):
        if ready(events):
            break
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.05)
    assert await agent.request_stop(by_user=by_user) is True
    await task
    finish_reason = "user_stopped" if by_user else "interrupted"
    assert events[-1] == {"type": "done", "finish_reason": finish_reason}
    return events


def _prompted(messages: list[ModelMessage], text: str) -> bool:
    return any(
        isinstance(part, UserPromptPart) and part.content == text
        for message in messages
        if isinstance(message, ModelRequest)
        for part in message.parts
    )


@pytest.mark.asyncio
async def test_a_stop_mid_command_keeps_the_call_and_tells_the_next_turn(
    tmp_path: Path, message_store: MessageStore
) -> None:
    sent: list[list[ModelMessage]] = []
    release = asyncio.Event()

    async def model(messages: list[ModelMessage], _info: Any):
        sent.append(messages)
        if _prompted(messages, "next"):
            yield "Okay."
            return
        yield "Running the tests."
        yield {0: DeltaToolCall(name="slow_command", json_args="{}", tool_call_id="call-1")}

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    async def slow_command() -> str:
        await release.wait()
        return "passed"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(agent, "run the tests", lambda events: any(e["type"] == "tool_call" for e in events))

    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    _prompt, call, sealed = history
    assert [type(part).__name__ for part in call.parts] == ["TextPart", "ToolCallPart"]
    result = sealed.parts[0]
    assert isinstance(result, ToolReturnPart)
    assert result.tool_call_id == "call-1"
    assert result.outcome == "failed"
    assert result.content.startswith("Stopped by the user after ")
    assert "while still running" in result.content

    async for _event in agent.run_turn(prompt="next"):
        pass

    # One request: the call's result, the note, then the new prompt.
    request = sent[-1][-1]
    assert [type(part).__name__ for part in request.parts] == [
        "ToolReturnPart",
        "UserPromptPart",
        "UserPromptPart",
    ]
    assert _events(request.parts[1].content) == ["turn_stopped"]
    assert request.parts[2].content == "next"

    # The new turn's reply is saved once, after its prompt.
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert isinstance(history[-1], ModelResponse)
    assert history[-1].parts[0].content == "Okay."
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert [record["content"] for record in records if record["role"] == "user"] == [
        "run the tests",
        "next",
    ]


@pytest.mark.asyncio
async def test_a_turn_the_app_stops_is_not_saved_as_the_users_stop(
    tmp_path: Path, message_store: MessageStore
) -> None:
    """Shutdown and a lost sign-in stop turns too (``request_stop(by_user=False)``);
    neither the chat nor the model is told that the user stopped them."""
    sent: list[list[ModelMessage]] = []
    release = asyncio.Event()

    async def model(messages: list[ModelMessage], _info: Any):
        sent.append(messages)
        if _prompt_texts(messages[-1])[-1:] == ["go on"]:
            yield "Okay."
            return
        yield {0: DeltaToolCall(name="slow_command", json_args="{}", tool_call_id=f"call-{len(sent)}")}

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    async def slow_command() -> str:
        await release.wait()
        return "passed"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(
        agent,
        "run the tests",
        lambda events: any(e["type"] == "tool_call" for e in events),
        by_user=False,
    )

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["finish_reason"] == "interrupted"
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    result = history[-1].parts[0]
    assert isinstance(result, ToolReturnPart)
    assert result.content.startswith("Stopped by the app after ")

    async for _event in agent.run_turn(prompt="go on"):
        pass

    _result, note, prompt = sent[-1][-1].parts
    assert _events(note.content) == ["turn_interrupted"]
    assert "The user stopped" not in note.content
    assert prompt.content == "go on"

    # The user's own stop is still theirs.
    await _stop_when(
        agent,
        "run the tests again",
        lambda events: any(e["type"] == "tool_call" for e in events),
    )
    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert records[-1]["finish_reason"] == "user_stopped"


@pytest.mark.asyncio
async def test_a_stop_mid_reply_keeps_what_had_streamed(
    tmp_path: Path, message_store: MessageStore
) -> None:
    async def model(messages: list[ModelMessage], _info: Any):
        if not any(
            isinstance(part, ToolReturnPart)
            for message in messages
            if isinstance(message, ModelRequest)
            for part in message.parts
        ):
            yield {0: DeltaToolCall(name="look", json_args="{}", tool_call_id="call-1")}
            return
        yield "Here is what I found"
        await asyncio.Event().wait()

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    def look() -> str:
        return "three files"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(
        agent,
        "look around",
        lambda events: any(e["type"] == "text_delta" for e in events),
    )

    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    _prompt, _call, tool_result, reply = history
    assert tool_result.parts[0].content == "three files"
    assert isinstance(reply, ModelResponse)
    assert [part.content for part in reply.parts] == ["Here is what I found"]


@pytest.mark.asyncio
async def test_a_model_switch_adds_no_note(
    tmp_path: Path, message_store: MessageStore
) -> None:
    sent: list[list[ModelMessage]] = []

    async def model(messages: list[ModelMessage], _info: Any):
        sent.append(messages)
        yield "Done."

    agent = _chat_agent(tmp_path, message_store, Agent(FunctionModel(stream_function=model)))
    async for _event in agent.run_turn(prompt="first"):
        pass

    agent._llm_id = "llm-b"
    async for _event in agent.run_turn(prompt="second"):
        pass

    (prompt,) = sent[-1][-1].parts
    assert prompt.content == "second"


@pytest.mark.asyncio
async def test_a_stop_keeps_the_results_of_calls_that_had_finished(
    tmp_path: Path, message_store: MessageStore
) -> None:
    release = asyncio.Event()

    async def model(messages: list[ModelMessage], _info: Any):
        yield {
            0: DeltaToolCall(name="commit", json_args="{}", tool_call_id="call-1"),
            1: DeltaToolCall(name="slow_command", json_args="{}", tool_call_id="call-2"),
        }

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    def commit() -> str:
        return "committed abc123"

    @model_agent.tool_plain
    async def slow_command() -> str:
        await release.wait()
        return "passed"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(
        agent,
        "commit, then run the tests",
        lambda events: any(
            e["type"] == "tool_result" and e.get("call_id") == "call-1" for e in events
        ),
    )

    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    _prompt, _calls, results = history
    commit_result, slow_result = results.parts
    # The commit ran: the model sees its result, not "Not run".
    assert (commit_result.tool_call_id, commit_result.content) == ("call-1", "committed abc123")
    assert slow_result.tool_call_id == "call-2"
    assert slow_result.content.startswith("Stopped by the user after ")


@pytest.mark.asyncio
async def test_a_stop_that_races_a_failure_is_saved_as_a_stop(
    tmp_path: Path, message_store: MessageStore
) -> None:
    agent: ChatAgent

    async def model(messages: list[ModelMessage], _info: Any):
        if not any(
            isinstance(part, ToolReturnPart)
            for message in messages
            if isinstance(message, ModelRequest)
            for part in message.parts
        ):
            yield {0: DeltaToolCall(name="look", json_args="{}", tool_call_id="call-1")}
            return
        yield "Here is what I found so far"
        # The chat is stopped while this request fails.
        await agent._lifecycle_controller.stop_requested()
        raise RuntimeError("gateway went away")

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    def look() -> str:
        return "three files"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    async for _event in agent.run_turn(prompt="look around"):
        pass

    lines = await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1")
    (meta,) = [line for line in lines if line.get("kind") == "turn_meta"]
    assert meta["ui"]["finish_reason"] == "user_stopped"
    assert "error" not in meta["ui"]
    # The reply the user saw is kept, after the tool round.
    history = await message_store.read_agent_history(workspace_id="ws1", chat_id="chat1")
    assert isinstance(history[-1], ModelResponse)
    assert [part.content for part in history[-1].parts] == ["Here is what I found so far"]


def _prompt_texts(request: ModelMessage) -> list[str]:
    return [part.content for part in request.parts if isinstance(part, UserPromptPart)]


@pytest.mark.asyncio
async def test_shells_lost_with_a_replaced_backend_are_noted_with_the_next_prompt(
    tmp_path: Path, message_store: MessageStore
) -> None:
    sent: list[list[ModelMessage]] = []

    async def model(messages: list[ModelMessage], _info: Any):
        sent.append(messages)
        if _prompted(messages, "start the dev server") and not any(
            isinstance(part, ToolReturnPart)
            for message in messages
            if isinstance(message, ModelRequest)
            for part in message.parts
        ):
            yield {0: DeltaToolCall(name="run_in_background", json_args="{}", tool_call_id="bg-1")}
            return
        yield "Okay."

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    def run_in_background() -> str:
        return "shell_id: 1"

    backend = SimpleNamespace(shell_session_id="shells-1")
    agent = _chat_agent(tmp_path, message_store, model_agent)
    build = agent._build

    async def build_with_backend():
        await build()
        agent._backend = backend

    agent._build = build_with_backend

    async def bind(_workspace_id: str, **_kwargs: Any):
        return None

    agent._bind_active_scratchpad_scope = bind

    async for _event in agent.run_turn(prompt="start the dev server"):
        pass
    # The chat was reloaded (or the runtime restarted): a new backend, whose
    # registry has none of the shells the first turn started.
    backend.shell_session_id = "shells-2"
    async for _event in agent.run_turn(prompt="is it up?"):
        pass

    # The prompt the shells were lost before goes out with the note.
    note, prompt = _prompt_texts(sent[-1][-1])
    assert _events(note) == ["session_reset"]
    assert prompt == "is it up?"

    async for _event in agent.run_turn(prompt="and now?"):
        pass

    # Later turns see the note where it was sent, once, and nothing new.
    history = sent[-1]
    assert _prompt_texts(history[-1]) == ["and now?"]
    notes = [
        text
        for message in history
        if isinstance(message, ModelRequest)
        for text in _prompt_texts(message)
        if "session_reset" in _events(text)
    ]
    assert len(notes) == 1


@pytest.mark.asyncio
async def test_a_compaction_after_an_approval_summarizes_the_notes_once(
    tmp_path: Path, message_store: MessageStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After an approval the run's own history holds the prompt's request, the
    notes that went out with it included: a compaction then summarizes them
    there, not again after the turn's work."""
    import local_runtime.chat.turn.compaction as turn_compaction_module
    import local_runtime.chat.turn.runner as turn_runner_module
    from pydantic_ai import DeferredToolRequests, DeferredToolResults
    from pydantic_ai.exceptions import ModelHTTPError
    from tests.chat.test_chat_agent_compaction import (
        _FakeContextCapability,
        _FakeSummarizationProcessor,
    )

    summarized: list[list[ModelMessage]] = []

    class _RecordingSummarizationProcessor(_FakeSummarizationProcessor):
        async def process(self, messages, focus=None, *, force=False):
            summarized.append(list(messages))
            return await super().process(messages, focus, force=force)

    async def approve(requests: DeferredToolRequests, **_kwargs: Any) -> DeferredToolResults:
        return DeferredToolResults(approvals={call.tool_call_id: True for call in requests.approvals})

    monkeypatch.setattr(turn_compaction_module, "ContextManagerCapability", _FakeContextCapability)
    monkeypatch.setattr(
        turn_compaction_module, "RuntimeSummarizationProcessor", _RecordingSummarizationProcessor
    )
    monkeypatch.setattr(turn_runner_module, "request_approval", approve)

    async def model(messages: list[ModelMessage], _info: Any):
        if not any(
            isinstance(part, ToolReturnPart) and part.tool_name == "deploy"
            for message in messages
            if isinstance(message, ModelRequest)
            for part in message.parts
        ):
            yield {0: DeltaToolCall(name="deploy", json_args="{}", tool_call_id="call-1")}
            return
        # The approved call ran; the next request no longer fits.
        raise ModelHTTPError(
            status_code=400, model_name="test", body={"type": "context_length_exceeded"}
        )
        yield "unreachable"

    model_agent = Agent(
        FunctionModel(stream_function=model), output_type=[str, DeferredToolRequests]
    )

    @model_agent.tool_plain(requires_approval=True)
    def deploy() -> str:
        return "deployed"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    build = agent._build

    async def build_with_context_manager():
        await build()
        agent._capabilities = [_FakeContextCapability()]

    agent._build = build_with_context_manager

    # The previous turn was stopped: its note goes out with the new prompt.
    await message_store.append_user_turn(workspace_id="ws1", chat_id="chat1", content="run the tests")
    await message_store.append_model_messages(
        workspace_id="ws1",
        chat_id="chat1",
        messages=[ModelResponse(parts=[TextPart(content="Running them.")])],
    )
    await message_store.append_turn_meta(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm-a",
        ui_meta={"finish_reason": "user_stopped"},
    )

    async for _event in agent.run_turn(prompt="deploy it"):
        pass

    (source,) = summarized
    notes = [
        part.content
        for message in source
        if isinstance(message, ModelRequest)
        for part in message.parts
        if isinstance(part, UserPromptPart) and "turn_stopped" in _events(part.content)
    ]
    assert len(notes) == 1
    # The turn's work so far ends the summarized history.
    assert isinstance(source[-1], ModelResponse)
    assert [part.tool_name for part in source[-1].parts] == ["deploy"]


@pytest.mark.asyncio
async def test_resume_carries_the_stopped_turn_on_in_the_same_message(
    tmp_path: Path, message_store: MessageStore
) -> None:
    """Resume (mode="continue") goes on with the stopped turn: no new user
    message, the model is told the user resumed it, and the turn ends as one
    message holding all of its work."""
    sent: list[list[ModelMessage]] = []
    release = asyncio.Event()

    async def model(messages: list[ModelMessage], _info: Any):
        sent.append(messages)
        if any("turn_resumed" in _events(text) for text in _prompt_texts(messages[-1])):
            yield "All 41 tests pass."
            return
        yield "Running the tests."
        yield {0: DeltaToolCall(name="slow_command", json_args="{}", tool_call_id="call-1")}

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    async def slow_command() -> str:
        await release.wait()
        return "passed"

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(agent, "run the tests", lambda events: any(e["type"] == "tool_call" for e in events))
    (stopped,) = [
        record
        for record in load_for_ui(
            await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
            chat_id="chat1",
        )
        if record["role"] == "assistant"
    ]

    events = [
        event
        async for event in agent.run_turn(
            prompt="", mode="continue", parent_message_id=stopped["message_id"]
        )
    ]

    # The stream starts from the work the turn had done.
    reset = next(event for event in events if event["type"] == "model_request_reset")
    assert reset["content"].startswith("Running the tests.")
    # The model reads how the turn ended, then that the user resumed it.
    sealed, stop_note, resume_note = sent[-1][-1].parts
    assert isinstance(sealed, ToolReturnPart) and sealed.tool_call_id == "call-1"
    assert _events(stop_note.content) == ["turn_stopped"]
    assert _events(resume_note.content) == ["turn_resumed"]
    # The committed message replaces the stopped one, with no user message.
    committed = next(event for event in events if event["type"] == "committed_message")
    assert committed["mode"] == "continue"
    assert committed["user_message"] is None
    assert "Running the tests." in committed["message"]["content"]
    assert "All 41 tests pass." in committed["message"]["content"]

    records = load_for_ui(
        await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
        chat_id="chat1",
    )
    assert [record["role"] for record in records] == ["user", "assistant"]
    assert records[0]["content"] == "run the tests"
    assert records[1]["finish_reason"] == "stop"
    assert records[1]["message_id"] == committed["message"]["message_id"]
    assert records[1]["content"] == committed["message"]["content"]
    assert isinstance(records[1]["paused_ms"], int)

    # It ended, so it can't be resumed again, by id or as the last turn.
    for parent_message_id in (records[1]["message_id"], None):
        with pytest.raises(ValueError, match="can no longer be resumed"):
            async for _event in agent.run_turn(
                prompt="", mode="continue", parent_message_id=parent_message_id
            ):
                pass


@pytest.mark.asyncio
async def test_a_resumed_turn_stopped_again_can_be_resumed_again(
    tmp_path: Path, message_store: MessageStore
) -> None:
    release = asyncio.Event()

    async def model(messages: list[ModelMessage], _info: Any):
        resumes = sum(
            "turn_resumed" in _events(text)
            for message in messages
            if isinstance(message, ModelRequest)
            for text in _prompt_texts(message)
        )
        if resumes == 2:
            yield "Done at last."
            return
        yield f"Step {resumes + 1}."
        yield {0: DeltaToolCall(name="slow_command", json_args="{}", tool_call_id=f"call-{resumes + 1}")}

    model_agent = Agent(FunctionModel(stream_function=model))

    @model_agent.tool_plain
    async def slow_command() -> str:
        await release.wait()
        return "passed"

    async def assistant_records() -> list[dict[str, Any]]:
        return [
            record
            for record in load_for_ui(
                await message_store.read_ui_history(workspace_id="ws1", chat_id="chat1"),
                chat_id="chat1",
            )
            if record["role"] == "assistant"
        ]

    agent = _chat_agent(tmp_path, message_store, model_agent)
    await _stop_when(agent, "do the steps", lambda events: any(e["type"] == "tool_call" for e in events))
    (first,) = await assistant_records()

    # Resume, then stop it again mid-command.
    events: list[dict[str, Any]] = []

    async def consume() -> None:
        async for event in agent.run_turn(prompt="", mode="continue", parent_message_id=first["message_id"]):
            events.append(event)

    task = asyncio.create_task(consume())
    for _ in range(200):
        if any(e["type"] == "tool_call" for e in events):
            break
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.05)
    assert await agent.request_stop() is True
    await task

    (second,) = await assistant_records()
    assert second["finish_reason"] == "user_stopped"
    assert "Step 1." in second["content"] and "Step 2." in second["content"]

    # A client that stopped the turn live has no id for it: the last turn is resumed.
    async for _event in agent.run_turn(prompt="", mode="continue"):
        pass

    (final,) = await assistant_records()
    assert final["finish_reason"] == "stop"
    for text in ("Step 1.", "Step 2.", "Done at last."):
        assert text in final["content"]


@pytest.mark.asyncio
async def test_a_later_turn_finds_an_earlier_one_in_the_transcript(
    tmp_path: Path, message_store: MessageStore
) -> None:
    import json

    from local_runtime.harness.capabilities.transcript import TranscriptCapability

    async def segments() -> list[Path]:
        return await message_store.transcript_files(workspace_id="ws1", chat_id="chat1")

    found: list[str] = []

    async def model(messages: list[ModelMessage], _info: Any):
        last = messages[-1]
        returned = [part.content for part in last.parts if isinstance(part, ToolReturnPart)]
        if returned:
            found.extend(returned)
            yield "It was 8123."
        elif any(isinstance(part, UserPromptPart) and part.content == "Which port?" for part in last.parts):
            yield {0: DeltaToolCall(
                name="search_transcript", json_args=json.dumps({"query": "port"}), tool_call_id="find",
            )}
        else:
            yield "The server is on port 8123."

    model_agent = Agent(
        FunctionModel(stream_function=model), capabilities=[TranscriptCapability(segments=segments)],
    )
    agent = _chat_agent(tmp_path, message_store, model_agent)
    for prompt in ("Start the server", "Which port?"):
        async for _event in agent.run_turn(prompt=prompt):
            pass

    (result,) = found
    assert result.startswith('2 messages match "port", best first:')
    assert "The server is on port 8123." in result
