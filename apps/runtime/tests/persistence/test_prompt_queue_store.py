from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from cairnly_sdk.client.ws_protocol import PromptMessage


@pytest.mark.asyncio
async def test_prompt_queue_is_fifo_and_removable(tmp_session_factory) -> None:
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="chat-1")
    queue = SqlitePromptQueueStore(tmp_session_factory)

    first = await queue.enqueue(
        PromptMessage(chat_id="chat-1", prompt="first", image_urls=["https://img/1"])
    )
    second = await queue.enqueue(PromptMessage(chat_id="chat-1", prompt="second"))
    assert [first.position, second.position] == [1, 2]

    items = await queue.list("chat-1")
    assert [item.prompt for item in items] == ["first", "second"]
    assert [item.position for item in items] == [1, 2]
    claimed = await queue.claim_next("chat-1", "stream-1")
    assert claimed is not None
    assert claimed.queue_id == first.queue_id
    assert claimed.state == "starting"
    reopened_queue = SqlitePromptQueueStore(tmp_session_factory)
    reopened_claim = await reopened_queue.get_claimed("chat-1")
    assert reopened_claim is not None
    assert reopened_claim.queue_id == first.queue_id
    assert [item.queue_id for item in await queue.list("chat-1")] == [second.queue_id]

    assert await queue.remove("chat-1", first.queue_id) is False
    assert await queue.release_claim("chat-1", first.queue_id) is True
    assert [item.queue_id for item in await queue.list("chat-1")] == [
        first.queue_id,
        second.queue_id,
    ]

    claimed = await queue.claim_next("chat-1", "stream-2")
    assert claimed is not None
    assert await queue.complete_claim("chat-1", claimed.queue_id) is True

    assert await queue.remove("chat-1", first.queue_id) is False
    remaining = await queue.list("chat-1")
    assert [item.queue_id for item in remaining] == [second.queue_id]
    assert remaining[0].position == 1


def _racing_after_commit(factory, race):
    """A session factory whose commits are followed at once by ``race``."""

    @asynccontextmanager
    async def session_factory():
        async with factory() as session:
            commit = session.commit

            async def commit_then_race():
                await commit()
                await race()

            session.commit = commit_then_race
            yield session

    return session_factory


@pytest.mark.asyncio
@pytest.mark.parametrize("queue_id", ["queue_mine", "external:om_mine"])
async def test_enqueue_returns_its_item_when_removed_before_returning(
    tmp_session_factory, queue_id
) -> None:
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="chat-race")
    queue = SqlitePromptQueueStore(tmp_session_factory)
    ahead = await queue.enqueue(PromptMessage(chat_id="chat-race", prompt="ahead"))
    removed = []

    async def desktop_remove():
        removed.append(await queue.remove("chat-race", queue_id))

    racing = SqlitePromptQueueStore(_racing_after_commit(tmp_session_factory, desktop_remove))
    item = await racing.enqueue(
        PromptMessage(chat_id="chat-race", prompt="mine", queue_id=queue_id)
    )

    assert removed == [True]
    assert (item.queue_id, item.prompt, item.state, item.position) == (
        queue_id,
        "mine",
        "queued",
        2,
    )
    assert [entry.queue_id for entry in await queue.list("chat-race")] == [ahead.queue_id]


@pytest.mark.asyncio
async def test_enqueue_returns_its_item_when_claimed_before_returning(
    tmp_session_factory,
) -> None:
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="chat-race")
    queue = SqlitePromptQueueStore(tmp_session_factory)
    await queue.enqueue(PromptMessage(chat_id="chat-race", prompt="running"))
    assert await queue.claim_next("chat-race", "stream-1") is not None
    claimed = []

    async def next_start_claims():
        claimed.append(await queue.claim_next("chat-race", "stream-2"))

    racing = SqlitePromptQueueStore(_racing_after_commit(tmp_session_factory, next_start_claims))
    item = await racing.enqueue(
        PromptMessage(chat_id="chat-race", prompt="mine", queue_id="queue_mine")
    )

    assert [entry.queue_id for entry in claimed] == ["queue_mine"]
    # A row already starting is not waiting ahead of the new one.
    assert (item.queue_id, item.prompt, item.position) == ("queue_mine", "mine", 1)
    assert await queue.list("chat-race") == []


@pytest.mark.asyncio
async def test_prompt_queue_round_trips_model_and_harness_selection(
    tmp_session_factory,
) -> None:
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="chat-selection")
    queue = SqlitePromptQueueStore(tmp_session_factory)
    original = PromptMessage(
        chat_id="chat-selection",
        submission_id="sub_1234567890abcdef",
        prompt="use the selected setup",
        enqueue=True,
        service="gateway",
        harness_mode="plan",
        llm_id="llm-special",
        extra_tool_server_ids=["docs", "browser"],
    )

    queued = await queue.enqueue(original)
    reopened = (await SqlitePromptQueueStore(tmp_session_factory).list("chat-selection"))[0]

    for item in (queued, reopened):
        assert item.submission_payload_hash == original.submission_payload_hash()
        assert item.service == "gateway"
        assert item.harness_mode == "plan"
        assert item.llm_id == "llm-special"
        assert item.extra_tool_server_ids == ["docs", "browser"]


@pytest.mark.asyncio
async def test_runtime_recovers_claims_without_replaying_committed_user_turns(
    tmp_session_factory,
) -> None:
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(
        user_id="user-1",
        chat_id="chat-committed",
    )
    await chats.create_chat(
        user_id="user-1",
        chat_id="chat-uncommitted",
    )
    queue = SqlitePromptQueueStore(tmp_session_factory)
    committed = await queue.enqueue(
        PromptMessage(chat_id="chat-committed", prompt="already persisted")
    )
    uncommitted = await queue.enqueue(
        PromptMessage(chat_id="chat-uncommitted", prompt="must be retried")
    )
    await queue.claim_next("chat-committed", "stream-1")
    await queue.claim_next("chat-uncommitted", "stream-2")

    class FakeMessageStore:
        async def read_ui_history(self, *, workspace_id: str, chat_id: str):
            if chat_id == "chat-committed":
                return [{"ui": {"queue_id": committed.queue_id}}]
            return []

    class FakeChatStore:
        async def get_chat_by_id(self, chat_id: str):
            return SimpleNamespace(chat_id=chat_id)

    class FakeChatRepository:
        async def get_chat_workspace_id(self, chat_id: str):
            return "ws-1"

    server = RuntimeSocketIOServer()
    server.prompt_queue_store = queue
    server.manager = SimpleNamespace(
        store=FakeChatStore(),
        chat_repository=FakeChatRepository(),
        message_store=FakeMessageStore(),
    )

    await server.recover_prompt_queue()

    assert await queue.get_claimed("chat-committed") is None
    assert await queue.list("chat-committed") == []
    assert await queue.get_claimed("chat-uncommitted") is None
    recovered = await queue.list("chat-uncommitted")
    assert [item.queue_id for item in recovered] == [uncommitted.queue_id]


@pytest.mark.asyncio
async def test_runtime_event_queue_keeps_model_xml_and_serializes_readable_ui(tmp_session_factory):
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="runtime-event")
    queue = SqlitePromptQueueStore(tmp_session_factory)
    xml = '<runtime_context kind="lifecycle" version="1"><info>internal</info></runtime_context>'
    prompt = PromptMessage(chat_id="runtime-event", prompt=xml, runtime_event={
        "kind": "lifecycle", "event_id": "turn-stopped", "summary": "Previous turn stopped.",
    })
    await queue.enqueue(prompt)
    reopened = SqlitePromptQueueStore(tmp_session_factory)
    item = await reopened.claim_next("runtime-event", "stream")
    assert item.prompt == xml
    assert item.runtime_event.audience == "model"
    assert item.model_dump()["prompt"] == "Previous turn stopped."
    assert "internal" not in str(item.model_dump())
    from cairnly_sdk.client.ws_protocol import parse_client_message
    with pytest.raises(ValueError, match="server-owned"):
        parse_client_message(prompt.model_dump())
    server = RuntimeSocketIOServer(prompt_queue_store=queue)
    ack = await server.sio.handlers["/"]["prompt"]("client", prompt.model_dump())
    assert not ack["accepted"]
    assert "server-owned" in ack["error"]


@pytest.mark.asyncio
async def test_claim_recovery_reads_the_workspace_from_real_chat_rows(tmp_session_factory):
    """A real chat row model has no workspace attribute; startup must not crash."""
    from local_runtime.chat.repository import ChatRepository
    from local_runtime.persistence.sql.models import WorkspaceModel

    async with tmp_session_factory() as session:
        session.add(WorkspaceModel(id="ws-real", workspace_root="/tmp/ws-real", client_context={}))
        await session.commit()
    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="chat-real", workspace_id="ws-real")
    queue = SqlitePromptQueueStore(tmp_session_factory)
    queued = await queue.enqueue(PromptMessage(chat_id="chat-real", prompt="resume me"))
    await queue.claim_next("chat-real", "stream-1")
    repository = ChatRepository.__new__(ChatRepository)
    repository._session_factory = tmp_session_factory
    reads = []

    class MessageStore:
        async def read_ui_history(self, *, workspace_id: str, chat_id: str):
            reads.append(workspace_id)
            return []

    server = RuntimeSocketIOServer()
    server.prompt_queue_store = queue
    server.manager = SimpleNamespace(
        store=chats, chat_repository=repository, message_store=MessageStore(),
    )

    await server.recover_prompt_queue()

    assert reads == ["ws-real"]
    assert [item.queue_id for item in await queue.list("chat-real")] == [queued.queue_id]


@pytest.mark.asyncio
async def test_people_first_chats_run_messages_before_waiting_runtime_wakeups(tmp_session_factory):
    chats = SqliteChatStore(tmp_session_factory)
    for chat_id in ("manager_chat", "ordinary"):
        await chats.create_chat(user_id="user-1", chat_id=chat_id)
    queue = SqlitePromptQueueStore(tmp_session_factory, people_first=lambda chat_id: chat_id.startswith("manager_"))

    def wakeup(chat_id: str, name: str) -> PromptMessage:
        return PromptMessage(chat_id=chat_id, prompt=f"<runtime_context>{name}</runtime_context>", runtime_event={
            "kind": "manager_worker_feedback", "event_id": name, "summary": f"Worker completed: {name}",
        })

    for chat_id in ("manager_chat", "ordinary"):
        await queue.enqueue(wakeup(chat_id, "first"))
        await queue.enqueue(wakeup(chat_id, "second"))
    hi = await queue.enqueue(PromptMessage(chat_id="manager_chat", prompt="hi"))
    later = await queue.enqueue(wakeup("manager_chat", "third"))
    assert (hi.position, later.position) == (1, 4), "A message goes ahead of waiting wakeups only"
    assert [item.prompt for item in await queue.list("manager_chat")] == [
        "hi", "<runtime_context>first</runtime_context>", "<runtime_context>second</runtime_context>",
        "<runtime_context>third</runtime_context>",
    ]
    claimed = [await queue.claim_next("manager_chat", f"s{index}") for index in range(4)]
    assert [item.queue_id for item in claimed][0] == hi.queue_id
    assert [item.runtime_event.event_id for item in claimed[1:]] == ["first", "second", "third"]

    ordinary = await queue.enqueue(PromptMessage(chat_id="ordinary", prompt="hi"))
    assert ordinary.position == 3
    assert (await queue.claim_next("ordinary", "s")).runtime_event.event_id == "first"


@pytest.mark.asyncio
async def test_a_starting_wakeup_takes_the_ones_waiting_behind_it(tmp_session_factory):
    from local_runtime.manager.events import FEEDBACK_PREAMBLE, combine_wakeups

    chats = SqliteChatStore(tmp_session_factory)
    await chats.create_chat(user_id="user-1", chat_id="manager_chat")
    queue = SqlitePromptQueueStore(
        tmp_session_factory, people_first=lambda chat_id: chat_id.startswith("manager_"),
        combine_wakeups=combine_wakeups, combined_chars=len(FEEDBACK_PREAMBLE) * 3 + 300,
    )

    def update(name: str) -> PromptMessage:
        return PromptMessage(chat_id="manager_chat", prompt=f"{FEEDBACK_PREAMBLE}<worker>{name}</worker>",
                             runtime_event={"kind": "manager_worker_feedback", "event_id": name, "summary": name})

    for name in ("api", "web", "feed", "docs"):
        await queue.enqueue(update(name))
    hi = await queue.enqueue(PromptMessage(chat_id="manager_chat", prompt="hi"))
    assert (await queue.claim_next("manager_chat", "person")).queue_id == hi.queue_id, "Messages are never absorbed"
    assert await queue.complete_claim("manager_chat", hi.queue_id)

    first = await queue.claim_next("manager_chat", "background")
    assert first.prompt.count(FEEDBACK_PREAMBLE) == 1
    assert [name for name in ("api", "web", "feed", "docs") if f"<worker>{name}</worker>" in first.prompt] == [
        "api", "web", "feed",
    ], "Updates join in order until the size cap"
    assert [item.runtime_event.event_id for item in await queue.list("manager_chat")] == ["docs"]
