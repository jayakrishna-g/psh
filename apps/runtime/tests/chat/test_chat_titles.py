"""A new chat is named from its first prompt with the chat's own model."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.repository import ChatRepository
from local_runtime.chat.sessions import SessionManager
from local_runtime.chat.title_events_router import on_chat_title_generated
from local_runtime.chat.titles import (
    TITLE_SOURCE_KEY,
    ChatTitlePublisher,
    ChatTitler,
    clean_title,
    may_generate_title,
    title_is_placeholder,
    title_request_text,
)
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.schemas.chat_title_events import ChatTitleGenerated
from local_runtime.settings import RuntimeSettings
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from cairnly_sdk.chat import ChatService

PREFS = {"llm_id": "model-a", "mode": "edit"}


class _Auth:
    async def effective_identity(
        self, *, user_id: str | None, user_email: str | None
    ) -> tuple[str, str | None]:
        return user_id or "user-1", user_email


class _Registry:
    """Hands out the chat's model and records which one was asked for."""

    def __init__(self, model: Any) -> None:
        self.model = model
        self.calls: list[tuple[str, bool]] = []

    async def build_model(self, llm_id: str, *, incognito: bool = False) -> Any:
        self.calls.append((llm_id, incognito))
        return self.model


class _App:
    def __init__(self) -> None:
        self.events: list[Any] = []

    def publish(self, event: Any) -> Any:
        self.events.append(event)
        return event


class _Emitter:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, str]]] = []

    async def broadcast(self, event: str, payload: dict[str, str]) -> None:
        self.events.append((event, payload))


def _naming(info: AgentInfo, title: str) -> ModelResponse:
    """The model's reply through the structured output tool."""
    return ModelResponse(
        parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={"title": title})]
    )


def _replying(title: str) -> FunctionModel:
    return FunctionModel(lambda _messages, info: _naming(info, title))


async def _repository(tmp_path: Path) -> tuple[ChatRepository, SqliteChatStore, str]:
    engine = await create_engine(tmp_path / "runtime.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    store = SqliteChatStore(session_factory)
    workspace_store = WorkspaceStore(session_factory)
    repository = ChatRepository(
        settings=RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "runtime.db"),
        store=store,
        chat_service=ChatService(store=store),
        message_store=MessageStore(data_root=tmp_path / "data", sessionmaker=session_factory),
        chat_meta_store=ChatMetaStore(data_root=tmp_path / "data"),
        auth=_Auth(),
        gateway=object(),
        workspace_store=workspace_store,
        session_factory=session_factory,
        scratchpad=None,
    )
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = await workspace_store.upsert(str(root))
    return repository, store, workspace.id


def _titler(
    store: SqliteChatStore, model: Any, *, enabled: bool = True
) -> tuple[ChatTitler, _Registry, _App]:
    registry = _Registry(model)
    app = _App()
    titler = ChatTitler(
        store=store,
        llm_registry=registry,
        publisher=ChatTitlePublisher(app),
        enabled=enabled,
    )
    return titler, registry, app


async def _settle(titler: ChatTitler) -> None:
    await asyncio.gather(*list(titler._tasks), return_exceptions=True)


def test_the_structured_title_is_tidied_for_the_sidebar() -> None:
    assert clean_title("Fix the flaky login test") == "Fix the flaky login test"
    # Wrapping quotes, markdown, closing punctuation and stray lines are dropped.
    assert clean_title('"Fix the flaky login test."') == "Fix the flaky login test"
    assert clean_title("**Plan the Q4 roadmap**") == "Plan the Q4 roadmap"
    assert clean_title("「修复登录测试」。") == "修复登录测试"
    assert clean_title("Plan the\n  Q4 roadmap") == "Plan the Q4 roadmap"
    # Long titles are cut between words.
    long = clean_title("Investigate why the nightly build of the desktop app fails on Windows runners")
    assert long == "Investigate why the nightly build of the desktop app fails"
    # A cut that ends on spaced punctuation drops the space with it.
    spaced = clean_title("Pourquoi le test d'intégration de la CI échoue toujours ? Analyse complète")
    assert spaced == "Pourquoi le test d'intégration de la CI échoue toujours"
    assert clean_title("  \n ") is None
    assert clean_title('""') is None


def test_the_title_model_sees_the_request_without_scratchpad_tokens() -> None:
    token = "scratch:file:ref_abcdefgh1234"
    assert title_request_text(f"Summarize {token} for\n\nthe team") == "Summarize for the team"
    assert title_request_text(token) is None
    assert len(title_request_text("x" * 5_000) or "") == 2_000


def test_only_placeholder_titles_are_replaced() -> None:
    assert title_is_placeholder("Fix the", {TITLE_SOURCE_KEY: "placeholder"})
    assert not title_is_placeholder("Fix the login", {TITLE_SOURCE_KEY: "generated"})
    assert not title_is_placeholder("My name", {TITLE_SOURCE_KEY: "user"})
    # Unmarked: an untitled chat (CLI, VS Code) qualifies; a named one doesn't.
    assert title_is_placeholder(None, {})
    assert title_is_placeholder("  ", None)
    assert not title_is_placeholder("MR !12: Fix login", {})
    # Forks, internal (e.g. manager) chats and SDK sessions are named elsewhere.
    placeholder = {TITLE_SOURCE_KEY: "placeholder"}
    assert may_generate_title("Fix the", placeholder)
    assert not may_generate_title("Fix the", {**placeholder, "forked_from_id": "chat-1"})
    assert not may_generate_title(None, {"cairnly_internal_purpose": "manager"})
    assert not may_generate_title(None, {"cairnly_runtime": {"sdk": True}})


@pytest.mark.asyncio
async def test_create_and_rename_record_where_the_title_came_from(tmp_path: Path) -> None:
    repository, _store, workspace_id = await _repository(tmp_path)

    placeholder = await repository.create_chat(
        workspace_id=workspace_id,
        title="Why does the nightly build fail on",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )
    assert placeholder.metadata[TITLE_SOURCE_KEY] == "placeholder"
    named = await repository.create_chat(
        workspace_id=workspace_id, title="MR !12: Fix login", composer_preferences=PREFS
    )
    assert TITLE_SOURCE_KEY not in named.metadata

    # A rename is the user's; a placeholder re-sent on a retry stays one; a
    # change that leaves the title alone leaves its source alone too.
    resent = await repository.update_chat(
        placeholder.chat_id, title="Why does the nightly build fail on", title_is_placeholder=True
    )
    assert resent.metadata[TITLE_SOURCE_KEY] == "placeholder"
    pinned = await repository.update_chat(placeholder.chat_id, is_pinned=True)
    assert pinned.metadata[TITLE_SOURCE_KEY] == "placeholder"
    renamed = await repository.update_chat(placeholder.chat_id, title="Nightly build")
    assert renamed.metadata[TITLE_SOURCE_KEY] == "user"


@pytest.mark.asyncio
async def test_a_placeholder_title_is_replaced_from_the_first_prompt(tmp_path: Path) -> None:
    repository, store, workspace_id = await _repository(tmp_path)
    chat = await repository.create_chat(
        workspace_id=workspace_id,
        title="Why does the nightly build fail on",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )
    before = await store.get_chat_by_id(chat.chat_id)
    titler, registry, app = _titler(store, _replying("Nightly Windows build failures"))

    titler.prompt_committed(chat.chat_id, "Why does the nightly build fail on Windows?")
    await _settle(titler)

    after = await store.get_chat_by_id(chat.chat_id)
    assert after.title == "Nightly Windows build failures"
    assert after.metadata[TITLE_SOURCE_KEY] == "generated"
    # A title the runtime fills in is not activity: the chat keeps its place.
    assert after.updated_at == before.updated_at
    assert registry.calls == [("model-a", False)]
    [event] = app.events
    assert isinstance(event, ChatTitleGenerated)
    assert (event.workspace_id, event.chat_id, event.title) == (
        workspace_id,
        chat.chat_id,
        "Nightly Windows build failures",
    )

    # Once per chat: a later prompt starts nothing.
    titler.prompt_committed(chat.chat_id, "And on macOS?")
    assert not titler._tasks
    assert len(registry.calls) == 1


@pytest.mark.asyncio
async def test_an_incognito_chat_is_named_by_its_incognito_model(tmp_path: Path) -> None:
    repository, store, workspace_id = await _repository(tmp_path)
    chat = await repository.create_chat(
        workspace_id=workspace_id,
        title=None,
        composer_preferences={**PREFS, "llm_id": "private-glm", "incognito": True},
    )
    titler, registry, _app = _titler(store, _replying("Private planning notes"))

    titler.prompt_committed(chat.chat_id, "Help me plan my week")
    await _settle(titler)

    assert registry.calls == [("private-glm", True)]
    assert (await store.get_chat_by_id(chat.chat_id)).title == "Private planning notes"


@pytest.mark.asyncio
async def test_a_rename_during_generation_wins(tmp_path: Path) -> None:
    repository, store, workspace_id = await _repository(tmp_path)
    chat = await repository.create_chat(
        workspace_id=workspace_id,
        title="Plan the release",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )

    async def rename_first(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        await repository.update_chat(chat.chat_id, title="Release 2.4")
        return _naming(info, "Release planning")

    titler, _registry, app = _titler(store, FunctionModel(rename_first))
    titler.prompt_committed(chat.chat_id, "Plan the release")
    await _settle(titler)

    after = await store.get_chat_by_id(chat.chat_id)
    assert (after.title, after.metadata[TITLE_SOURCE_KEY]) == ("Release 2.4", "user")
    assert app.events == []


@pytest.mark.asyncio
async def test_named_chats_failures_and_the_switch_keep_the_title(tmp_path: Path) -> None:
    repository, store, workspace_id = await _repository(tmp_path)
    named = await repository.create_chat(
        workspace_id=workspace_id, title="MR !12: Fix login", composer_preferences=PREFS
    )
    titler, registry, app = _titler(store, _replying("Login fix review"))
    titler.prompt_committed(named.chat_id, "Review this MR")
    await _settle(titler)
    assert (await store.get_chat_by_id(named.chat_id)).title == "MR !12: Fix login"
    assert registry.calls == []

    failing = await repository.create_chat(
        workspace_id=workspace_id,
        title="Why does it",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )

    def fail(_messages: list[ModelMessage], _info: AgentInfo) -> ModelResponse:
        raise RuntimeError("provider unavailable")

    titler, _registry, app = _titler(store, FunctionModel(fail))
    titler.prompt_committed(failing.chat_id, "Why does it fail?")
    await _settle(titler)
    after = await store.get_chat_by_id(failing.chat_id)
    assert (after.title, after.metadata[TITLE_SOURCE_KEY]) == ("Why does it", "placeholder")
    assert app.events == []

    titler, registry, _app = _titler(store, _replying("Unused"), enabled=False)
    titler.prompt_committed(failing.chat_id, "Why does it fail?")
    assert not titler._tasks and registry.calls == []

    # A prompt with nothing to name it by never builds the model.
    titler, registry, app = _titler(store, _replying("Unused"))
    titler.prompt_committed(failing.chat_id, "scratch:file:ref_abcdefgh1234")
    await _settle(titler)
    assert registry.calls == [] and app.events == []


@pytest.mark.asyncio
async def test_a_reply_outside_the_schema_gets_one_more_try(tmp_path: Path) -> None:
    repository, store, workspace_id = await _repository(tmp_path)
    chat = await repository.create_chat(
        workspace_id=workspace_id,
        title="Plan the release",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )
    replies: list[str] = []

    def text_first(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        replies.append("call")
        if len(replies) == 1:
            return ModelResponse(parts=[TextPart(content="How about: Release planning")])
        return _naming(info, "Release planning")

    titler, _registry, _app = _titler(store, FunctionModel(text_first))
    titler.prompt_committed(chat.chat_id, "Plan the release")
    await _settle(titler)
    assert len(replies) == 2
    assert (await store.get_chat_by_id(chat.chat_id)).title == "Release planning"

    # A model that never answers in the schema leaves the placeholder.
    stubborn = await repository.create_chat(
        workspace_id=workspace_id,
        title="Plan the launch",
        title_is_placeholder=True,
        composer_preferences=PREFS,
    )
    titler, _registry, app = _titler(
        store, FunctionModel(lambda _messages, _info: ModelResponse(parts=[TextPart(content="Launch")]))
    )
    titler.prompt_committed(stubborn.chat_id, "Plan the launch")
    await _settle(titler)
    after = await store.get_chat_by_id(stubborn.chat_id)
    assert (after.title, after.metadata[TITLE_SOURCE_KEY]) == ("Plan the launch", "placeholder")
    assert app.events == []


@pytest.mark.asyncio
async def test_generated_titles_reach_every_client() -> None:
    emitter = _Emitter()
    await on_chat_title_generated(
        ChatTitleGenerated(workspace_id="ws-1", chat_id="chat-1", title="Nightly build"),
        emit_socket=emitter,
    )
    assert emitter.events == [
        ("chat_title_updated", {"workspace_id": "ws-1", "chat_id": "chat-1", "title": "Nightly build"})
    ]
    event = ChatTitlePublisher(RuntimeEventApp()).generated(
        workspace_id="ws-1", chat_id="chat-1", title="Nightly build"
    )
    assert (event.type, event.scope_key) == ("chat_title.generated", "chat-1")


class _CommittingAgent:
    state = "idle"

    def __init__(self, *, duplicate: bool) -> None:
        self.duplicate = duplicate

    async def run_turn(self, *, prompt: str | None, **_kwargs: Any):
        commit = {"type": "prompt_committed", "user_message_id": "m-1"}
        yield {**commit, "duplicate": True} if self.duplicate else commit
        yield {"type": "done"}


@pytest.mark.asyncio
@pytest.mark.parametrize("duplicate", [False, True])
async def test_a_committed_prompt_starts_the_title_once(
    tmp_path: Path, tmp_db, tmp_session_factory, runtime_settings, duplicate: bool,
) -> None:
    # Turn admission checks the chat's owner and project, so the chat is real.
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    workspace = await manager.workspace_store.upsert(str(tmp_path))
    await manager.store.create_chat(user_id="test-user", chat_id="chat-1", workspace_id=workspace.id)
    agent = _CommittingAgent(duplicate=duplicate)

    async def _agent(_chat_id: str) -> _CommittingAgent:
        return agent

    manager._get_or_build_agent = _agent
    started: list[tuple[str, str | None]] = []
    manager.chat_titler = MagicMock(prompt_committed=lambda *args: started.append(args), close=AsyncMock())

    try:
        seen = [event["type"] async for event in manager.run_prompt("chat-1", prompt="Plan the release")]
    finally:
        await manager.close_all()

    assert seen == ["prompt_committed", "done"]
    # A replayed submission was named on its first commit, if at all.
    assert started == ([] if duplicate else [("chat-1", "Plan the release")])
