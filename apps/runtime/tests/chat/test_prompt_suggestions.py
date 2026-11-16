"""The user's likely next prompt, suggested from a chat's latest exchange."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.chat.suggestions import (
    SUGGESTION_KEY,
    PromptSuggester,
    PromptSuggestion,
    SuggestionUnavailable,
    clean_suggestion,
    final_answer,
    latest_exchange,
    suggestion_request_text,
)
from local_runtime.persistence.chat.chat_metadata import ChatMetadata
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from sqlalchemy import event as sa_event

PREFS = {"composer_preferences": {"llm_id": "model-a", "mode": "edit"}}
NOW = datetime(2026, 10, 8, 12, 0, tzinfo=UTC)
JUST_NOW = (NOW - timedelta(minutes=1)).isoformat()


def _user(text: str, message_id: str = "u-1", ts: str = JUST_NOW) -> dict[str, Any]:
    return {
        "kind": "model_message",
        "id": message_id,
        "ts": ts,
        "payload": {"kind": "request", "parts": [{"part_kind": "user-prompt", "content": text}]},
    }


def _reply(
    text: str,
    message_id: str = "a-1",
    ts: str = JUST_NOW,
    finish: str = "stop",
    parts: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    ui: dict[str, Any] = {"content": text, "finish_reason": finish}
    if parts is not None:
        ui["content_parts"] = parts
    return [
        {
            "kind": "model_message",
            "id": message_id,
            "ts": ts,
            "payload": {"kind": "response", "parts": [{"part_kind": "text", "content": text}]},
        },
        {
            "kind": "turn_meta",
            "committed_msg_id": message_id,
            "ts": ts,
            "ui": ui,
        },
    ]


class _History:
    """The chat's JSONL lines, as the message store reads them."""

    def __init__(self) -> None:
        self.lines: list[dict[str, Any]] = []
        self.reads = 0
        # When set, the next read takes its lines and then waits for it.
        self.hold: asyncio.Event | None = None
        self.held = asyncio.Event()

    async def read_ui_history(self, *, workspace_id: str, chat_id: str) -> list[dict[str, Any]]:
        self.reads += 1
        lines = list(self.lines)
        hold, self.hold = self.hold, None
        if hold is not None:
            self.held.set()
            await hold.wait()
        return lines


class _Meta:
    """The chat's meta.json: stamped when a turn finishes."""

    def __init__(self) -> None:
        self.updated_at = JUST_NOW
        self.pending_plan_slug: str | None = None

    def load(self, *, workspace_id: str, chat_id: str) -> ChatMetadata:
        return ChatMetadata(
            chat_id=chat_id,
            workspace_id=workspace_id,
            updated_at=self.updated_at,
            pending_plan_slug=self.pending_plan_slug,
        )


class _Registry:
    def __init__(self, model: Any) -> None:
        self.model = model
        self.calls: list[tuple[str, bool]] = []

    async def build_model(self, llm_id: str, *, incognito: bool = False) -> Any:
        self.calls.append((llm_id, incognito))
        return self.model


def _suggesting(prompt: str | None) -> FunctionModel:
    def reply(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={"prompt": prompt})]
        )

    return FunctionModel(reply)


async def _store(tmp_path: Path, *, metadata: dict[str, Any] = PREFS) -> tuple[SqliteChatStore, str]:
    engine = await create_engine(tmp_path / "runtime.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    store = SqliteChatStore(session_factory)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = await WorkspaceStore(session_factory).upsert(str(root))
    chat = await store.create_chat(
        user_id="user-1", title="Flaky test", metadata=metadata, extra={}, workspace_id=workspace.id
    )
    return store, chat.chat_id


def _suggester(
    store: SqliteChatStore, history: _History, model: Any, meta: _Meta | None = None
) -> tuple[PromptSuggester, _Registry]:
    registry = _Registry(model)
    suggester = PromptSuggester(
        store=store,
        message_store=history,
        meta_store=meta or _Meta(),
        llm_registry=registry,
    )
    return suggester, registry


def _records(*lines: dict[str, Any]) -> list[dict[str, Any]]:
    from local_runtime.persistence.chat.history_codec import load_for_ui

    return load_for_ui(lines, chat_id="chat-1")


def test_only_a_finished_reply_has_a_next_step() -> None:
    user, reply = _user("Fix the flaky test"), _reply("Fixed it. Want me to add a regression test?")
    exchange = latest_exchange(_records(user, *reply))
    assert exchange is not None
    assert (exchange.prompt, exchange.reply["message_id"], exchange.earlier_prompts) == (
        "Fix the flaky test",
        "a-1",
        (),
    )
    # A notice after the reply doesn't count; a newer prompt waits for its reply.
    compaction = {"kind": "compaction", "id": "c-1", "ts": JUST_NOW, "summary": "…"}
    assert latest_exchange(_records(user, *reply, compaction)) == exchange
    assert latest_exchange(_records(user, *reply, _user("And the other one", "u-2"))) is None
    # A failed or stopped turn has no next step to offer.
    assert latest_exchange(_records(user, *_reply("Boom", finish="error"))) is None
    assert latest_exchange(_records(user, *_reply("Partial", finish="user_stopped"))) is None
    assert latest_exchange([]) is None


def test_the_final_answer_is_the_text_after_the_last_tool_call_or_reasoning() -> None:
    parts = [
        {"type": "reasoning", "text": "The user wants the test fixed."},
        {"type": "text", "text": "Let me look at the test."},
        {"type": "tool-call", "toolName": "read_file", "args": {}},
        {"type": "tool-result", "result": "..."},
        {"type": "text", "text": "Fixed it: the retry raced the timeout.\n\n- Want a regression test?"},
    ]
    assert final_answer({"content": "ignored", "content_parts": parts}) == (
        "Fixed it: the retry raced the timeout.\n\n- Want a regression test?"
    )
    # A reply that ends on work keeps its last text; one saved without parts its whole content.
    assert final_answer({"content_parts": parts[:3]}) == "Let me look at the test."
    assert final_answer({"content": " Done. ", "content_parts": []}) == "Done."


def test_the_model_sees_earlier_prompts_the_last_one_and_the_whole_answer() -> None:
    earlier = [_user(f"Step {n}: " + "detail " * 300, f"u-{n}") for n in range(1, 25)]
    replies = [line for n in range(1, 25) for line in _reply(f"Done with step {n}.", f"a-{n}")]
    turns = [line for pair in zip(earlier, replies[0::2], replies[1::2], strict=True) for line in pair]
    long_answer = "Paragraph. " * 900
    latest = [
        _user("Summarize scratch:file:ref_abcdefgh1234 for\n the team", "u-last"),
        *_reply(long_answer, "a-last", parts=[
            {"type": "tool-call", "toolName": "read_file", "args": {}},
            {"type": "text", "text": long_answer},
        ]),
    ]
    exchange = latest_exchange(_records(*turns, *latest))
    assert exchange is not None
    # The last twenty earlier prompts, oldest first, each cut short.
    assert len(exchange.earlier_prompts) == 20
    assert exchange.earlier_prompts[0].startswith("Step 5: ")
    assert all(len(prompt) <= 1_000 for prompt in exchange.earlier_prompts)

    request = suggestion_request_text(exchange)
    assert request is not None
    assert request.startswith("Earlier prompts in this chat, oldest first:\n- Step 5: ")
    assert "\n\nUser:\nSummarize for the team\n\nAssistant's final answer:\n" in request
    # The final answer goes in whole.
    assert request.endswith(long_answer.strip())

    no_earlier = latest_exchange(_records(*latest))
    assert no_earlier is not None
    assert suggestion_request_text(no_earlier).startswith("User:\n")
    empty = latest_exchange(_records(_user("Hi"), *_reply("  ")))
    assert empty is None or suggestion_request_text(empty) is None


def test_the_suggestion_is_tidied() -> None:
    assert clean_suggestion('"Add a regression test for the retry path"') == "Add a regression test for the retry path"
    # A question stays a question.
    assert clean_suggestion("**Can you also update the docs?**") == "Can you also update the docs?"
    assert clean_suggestion("“Run the full suite”") == "Run the full suite"
    assert clean_suggestion("## Run the full suite") == "Run the full suite"
    # Marks the words themselves use stay.
    for kept in (
        "Add a test for `parse_args`",
        "Explain `__init__`",
        "Change the label to 'Save'",
        "'Save' or 'Cancel'?",
        "#123: fix the flaky test",
        "把按钮文字改成「保存」",
    ):
        assert clean_suggestion(kept) == kept
    long = clean_suggestion("Refactor " + "the retry path " * 20)
    assert long is not None and len(long) <= 160 and not long.endswith(" ")
    for nothing in ("  ", "**", '""', "?", None, "null", "None", '"null"', "`null`", "N/A", "null,", "None!", "(none)"):
        assert clean_suggestion(nothing) is None


@pytest.mark.asyncio
async def test_a_fresh_reply_gets_a_suggestion_once(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it. A regression test would keep it fixed.")]
    suggester, registry = _suggester(store, history, _suggesting("Add a regression test for it"))
    before = await store.get_chat_by_id(chat_id)

    first = await suggester.suggest(chat_id, "a-1", now=NOW)

    assert first == PromptSuggestion("a-1", "Add a regression test for it")
    assert registry.calls == [("model-a", False)]
    after = await store.get_chat_by_id(chat_id)
    assert after.extra[SUGGESTION_KEY] == {"message_id": "a-1", "prompt": "Add a regression test for it"}
    # Caching it is not activity: the chat keeps its place in lists.
    assert after.updated_at == before.updated_at
    # Asking again, or from another window, reads the cache and not the history.
    reads = history.reads
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == first
    assert (len(registry.calls), history.reads) == (1, reads)

    # A newer reply gets its own; the older one is no longer the newest.
    history.lines += [_user("Do it", "u-2"), *_reply("Added the test.", "a-2")]
    suggester._llm_registry = _Registry(_suggesting("Run the full suite"))
    assert await suggester.suggest(chat_id, "a-2", now=NOW) == PromptSuggestion("a-2", "Run the full suite")
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")


@pytest.mark.asyncio
async def test_no_next_step_is_remembered_but_a_failure_is_not(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Which option?"), *_reply("Do you want A or B?")]
    suggester, registry = _suggester(store, history, _suggesting(None))
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    assert len(registry.calls) == 1

    store, chat_id = await _store(tmp_path / "failing")

    def fail(_messages: list[ModelMessage], _info: AgentInfo) -> ModelResponse:
        raise RuntimeError("provider unavailable")

    suggester, registry = _suggester(store, history, FunctionModel(fail))
    # A failure is told apart from "no next step", so the client can ask again.
    with pytest.raises(SuggestionUnavailable):
        await suggester.suggest(chat_id, "a-1", now=NOW)
    assert SUGGESTION_KEY not in (await store.get_chat_by_id(chat_id)).extra
    # Not cached, so a later ask tries again.
    with pytest.raises(SuggestionUnavailable):
        await suggester.suggest(chat_id, "a-1", now=NOW)
    assert len(registry.calls) == 2


@pytest.mark.asyncio
async def test_a_spelled_out_null_is_no_next_step(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Thanks"), *_reply("Glad to help.")]
    suggester, registry = _suggester(store, history, _suggesting("null"))
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    # Remembered as "no next step", like a JSON null.
    assert (await store.get_chat_by_id(chat_id)).extra[SUGGESTION_KEY] == {"message_id": "a-1", "prompt": None}
    assert len(registry.calls) == 1


@pytest.mark.asyncio
async def test_a_reply_without_an_answer_is_settled_without_the_model(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    work = [{"type": "tool-call", "toolName": "run_tests", "args": {}}, {"type": "tool-result", "result": "ok"}]
    history.lines = [_user("Run the suite"), *_reply("", parts=work)]
    suggester, registry = _suggester(store, history, _suggesting("Unused"))

    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")

    assert registry.calls == []
    assert (await store.get_chat_by_id(chat_id)).extra[SUGGESTION_KEY] == {"message_id": "a-1", "prompt": None}


@pytest.mark.asyncio
async def test_old_replies_plans_unfinished_turns_and_incognito_chats(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    meta = _Meta()
    old = (NOW - timedelta(hours=3)).isoformat()
    history.lines = [_user("Fix it", ts=old), *_reply("Fixed.", ts=old)]
    suggester, registry = _suggester(store, history, _suggesting("Add a test"), meta)
    # A reply finished long ago is not worth a call.
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    # When meta.json says no turn finished lately, the history isn't even read.
    meta.updated_at = old
    reads = history.reads
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    assert history.reads == reads
    # A plan awaiting review is the next step.
    meta.updated_at, meta.pending_plan_slug = JUST_NOW, "fix-the-flaky-test"
    history.lines = [_user("Plan the fix"), *_reply("Here's the plan.")]
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    meta.pending_plan_slug = None
    # A failed turn, or a prompt still waiting, asks nothing.
    history.lines = [_user("Fix it"), *_reply("Boom", finish="error")]
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    history.lines = [_user("Fix it")]
    assert await suggester.suggest(chat_id, "a-1", now=NOW) == PromptSuggestion("a-1")
    assert registry.calls == []

    store, chat_id = await _store(
        tmp_path / "incognito",
        metadata={"composer_preferences": {"llm_id": "private-glm", "mode": "edit", "incognito": True}},
    )
    history.lines = [_user("Plan my week"), *_reply("Here's a plan.")]
    suggester, registry = _suggester(store, history, _suggesting("Make it lighter on Friday"))
    assert (await suggester.suggest(chat_id, "a-1", now=NOW)).prompt == "Make it lighter on Friday"
    assert registry.calls == [("private-glm", True)]

    with pytest.raises(KeyError):
        await suggester.suggest("chat_missing", "a-1", now=NOW)


@pytest.mark.asyncio
async def test_windows_asking_at_once_share_one_call(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]
    release = asyncio.Event()
    calls: list[str] = []

    async def slow(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append("call")
        await release.wait()
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={"prompt": "Add a test"})]
        )

    suggester, _registry = _suggester(store, history, FunctionModel(slow))
    first = asyncio.create_task(suggester.suggest(chat_id, "a-1", now=NOW))
    second = asyncio.create_task(suggester.suggest(chat_id, "a-1", now=NOW))
    await asyncio.sleep(0.05)
    release.set()
    assert await first == await second == PromptSuggestion("a-1", "Add a test")
    assert calls == ["call"]


@pytest.mark.asyncio
async def test_a_late_ask_reads_the_answer_another_window_cached(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]
    suggester, registry = _suggester(store, history, _suggesting("Add a test"))
    # One window's ask is still reading history, past its look at the cache...
    hold = history.hold = asyncio.Event()
    late = asyncio.create_task(suggester.suggest(chat_id, "a-1", now=NOW))
    await history.held.wait()
    # ...when another window's ask is answered and cached.
    first = await suggester.suggest(chat_id, "a-1", now=NOW)
    hold.set()

    assert await late == first == PromptSuggestion("a-1", "Add a test")
    assert len(registry.calls) == 1


@pytest.mark.asyncio
async def test_a_reply_outside_the_schema_gets_one_more_try(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]
    replies: list[str] = []

    def text_first(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        replies.append("call")
        if len(replies) == 1:
            return ModelResponse(parts=[TextPart(content="Maybe add a test?")])
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={"prompt": "Add a test"})]
        )

    suggester, _registry = _suggester(store, history, FunctionModel(text_first))
    assert (await suggester.suggest(chat_id, "a-1", now=NOW)).prompt == "Add a test"
    assert len(replies) == 2

    # A call naming another field is retried too, not taken as "no next step".
    store, chat_id = await _store(tmp_path / "misnamed")
    calls: list[str] = []

    def misnamed_first(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls.append("call")
        field = "next_prompt" if len(calls) == 1 else "prompt"
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={field: "Run the full suite"})]
        )

    suggester, _registry = _suggester(store, history, FunctionModel(misnamed_first))
    assert (await suggester.suggest(chat_id, "a-1", now=NOW)).prompt == "Run the full suite"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_a_suggestion_survives_a_failed_cache_write(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]

    async def broken_write(_chat_id: str, _extra: dict[str, Any]) -> bool:
        raise RuntimeError("database is locked")

    store.update_extra_quietly = broken_write
    suggester, _registry = _suggester(store, history, _suggesting("Add a regression test"))
    assert (await suggester.suggest(chat_id, "a-1", now=NOW)).prompt == "Add a regression test"


@pytest.mark.asyncio
async def test_the_next_prompt_cancels_a_suggestion_in_progress(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]
    started = asyncio.Event()

    async def slow(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        started.set()
        await asyncio.sleep(30)
        return ModelResponse(
            parts=[ToolCallPart(tool_name=info.output_tools[0].name, args={"prompt": "Too late"})]
        )

    suggester, _registry = _suggester(store, history, FunctionModel(slow))
    asking = asyncio.create_task(suggester.suggest(chat_id, "a-1", now=NOW))
    await started.wait()
    suggester.cancel(chat_id)

    assert await asking == PromptSuggestion("a-1")
    assert SUGGESTION_KEY not in (await store.get_chat_by_id(chat_id)).extra
    assert suggester._pending == {}


@pytest.mark.asyncio
async def test_a_prompt_committed_while_history_is_read_starts_no_call(tmp_path: Path) -> None:
    store, chat_id = await _store(tmp_path)
    history = _History()
    history.lines = [_user("Fix the flaky test"), *_reply("Fixed it.")]
    suggester, registry = _suggester(store, history, _suggesting("Too late"))
    hold = history.hold = asyncio.Event()
    asking = asyncio.create_task(suggester.suggest(chat_id, "a-1", now=NOW))
    await history.held.wait()
    # The chat's next prompt commits before the read is done: nothing is pending yet.
    suggester.cancel(chat_id)
    hold.set()

    assert await asking == PromptSuggestion("a-1")
    assert registry.calls == []
    assert suggester._pending == {}


@pytest.mark.asyncio
async def test_the_cache_write_keeps_a_concurrent_write_and_the_activity_time(tmp_path: Path) -> None:
    engine = await create_engine(tmp_path / "runtime.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    store = SqliteChatStore(session_factory)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = await WorkspaceStore(session_factory).upsert(str(root))
    chat = await store.create_chat(
        user_id="user-1", title="Flaky test", metadata=PREFS, extra={}, workspace_id=workspace.id
    )
    await store.update_chat(chat.chat_id, "user-1", extra_updates={"todos": [{"id": 1}]})
    before = await store.get_chat_by_id(chat.chat_id)
    statements: list[str] = []

    def record(_conn: Any, _cursor: Any, statement: str, *_args: Any) -> None:
        statements.append(statement.split()[0])

    sa_event.listen(engine.sync_engine, "before_cursor_execute", record)
    cached = {SUGGESTION_KEY: {"message_id": "a-1", "prompt": "把按钮文字改成「保存」"}}
    assert await store.update_extra_quietly(chat.chat_id, cached)
    sa_event.remove(engine.sync_engine, "before_cursor_execute", record)

    # One UPDATE merges the key, so nothing it read first can overwrite a
    # write that lands meanwhile.
    assert statements == ["UPDATE"]
    after = await store.get_chat_by_id(chat.chat_id)
    assert after.extra == {"todos": [{"id": 1}], **cached}
    assert after.updated_at == before.updated_at
    assert not await store.update_extra_quietly("chat_missing", cached)
    await engine.dispose()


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
async def test_a_committed_prompt_drops_the_chats_pending_suggestion(
    tmp_path: Path, tmp_db, tmp_session_factory, runtime_settings, duplicate: bool,
) -> None:
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    workspace = await manager.workspace_store.upsert(str(tmp_path))
    await manager.store.create_chat(user_id="test-user", chat_id="chat-1", workspace_id=workspace.id)
    agent = _CommittingAgent(duplicate=duplicate)

    async def _agent(_chat_id: str) -> _CommittingAgent:
        return agent

    manager._get_or_build_agent = _agent
    manager.chat_titler = MagicMock(close=AsyncMock())
    manager.prompt_suggester = MagicMock(close=AsyncMock())

    try:
        seen = [event["type"] async for event in manager.run_prompt("chat-1", prompt="Do it")]
    finally:
        await manager.close_all()

    assert seen == ["prompt_committed", "done"]
    if duplicate:
        manager.prompt_suggester.cancel.assert_not_called()
    else:
        manager.prompt_suggester.cancel.assert_called_once_with("chat-1")
