"""Chat completions bots use real Runtime routes, SQLite and controlled egress."""

import asyncio
import json
from types import SimpleNamespace

import httpx2
import pytest
from local_runtime.bots.config import load_bots_config
from local_runtime.bots.http_router import router
from local_runtime.deps import (
    get_auth_facade,
    get_session_manager,
    get_settings,
    require_auth_token,
)
from local_runtime.network import http as network

ACCOUNT = "alice"
REQUEST = "9d997daf-92db-4a39-9778-e442aec706fa"


class Auth:
    def __init__(self):
        self.account = ACCOUNT
        self.generation = 0

    async def capture_authenticated_account(self, *, expected_user_id):
        return (
            SimpleNamespace(user_id=self.account, generation=self.generation)
            if self.account == expected_user_id
            else None
        )

    async def authenticated_account_is_current(self, captured):
        return self.account == captured.user_id and self.generation == captured.generation


async def test_admin_completion_target_is_used_by_routes_and_reply_service(setup, monkeypatch):
    from local_runtime.gateway.proxy import GatewayProxy

    client, state, _ = setup
    state["manager"].bots.settings.bots_config_path = None
    catalog = {"bots": [state["definition"]], "discovery": False}

    async def read_catalog(self, **kwargs):
        return catalog

    monkeypatch.setattr(GatewayProxy, "request_json", read_catalog)
    response = await start(client, "Hello")
    assert response.status_code == 200, response.text
    assert "Hello from the bot" in response.text
    assert len(state["requests"]) == 1
    catalog["bots"] = []
    removed = await history(client)
    assert removed.status_code == 404


@pytest.fixture
async def setup(runtime_settings, tmp_session_factory, monkeypatch, tmp_path):
    from fastapi import Depends, FastAPI

    config = tmp_path / "bots.json"
    definition = {
        "id": "helper",
        "name": "Helper",
        "kind": "chat_completions",
        "endpoint_url": "https://provider.example.com/v1/chat/completions",
        "model": "helper-v1",
        "system_prompt": "Answer briefly",
        "api_key_env": "HELPER_API_KEY",
    }
    config.write_text(json.dumps({"bots": [definition]}))
    settings = runtime_settings.model_copy(update={"bots_config_path": config})
    monkeypatch.setenv("HELPER_API_KEY", "provider-secret")
    auth = Auth()
    state = {
        "service": None,
        "definition": definition,
        "config": config,
        "requests": [],
        "response": None,
    }

    class Manager:
        @property
        def bots(self):
            if state["service"] is None:
                from local_runtime.bots.service import BotCompletionsService
                from local_runtime.bots.store import SqliteBotConversationStore

                state["service"] = BotCompletionsService(
                    settings=settings,
                    auth=auth,
                    store=SqliteBotConversationStore(tmp_session_factory),
                )
            return state["service"]

    async def provider(request):
        state["requests"].append(request)
        assert request.url == definition["endpoint_url"]
        assert request.headers["Authorization"] == "Bearer provider-secret"
        assert not any(key.lower().startswith("x-cairnly") for key in request.headers)
        if state["response"] is not None:
            return state["response"](request)
        frames = [
            {"choices": [{"index": 0, "delta": {"content": "Hello "}, "finish_reason": None}]},
            {
                "choices": [
                    {"index": 0, "delta": {"content": "from the bot"}, "finish_reason": "stop"}
                ]
            },
        ]
        return httpx2.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            text="".join("data: " + json.dumps(frame) + "\n\n" for frame in frames)
            + "data: [DONE]\n\n",
        )

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    app = FastAPI()
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    app.state.expected_auth_token = "runtime-token"
    app.dependency_overrides[get_auth_facade] = lambda: auth
    app.dependency_overrides[get_settings] = lambda: settings
    manager = Manager()
    state["manager"] = manager
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.state.manager = manager
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app),
        base_url="http://runtime",
        headers={"Authorization": "Bearer runtime-token"},
    ) as client:
        yield client, state, auth
    if state["service"] is not None:
        await state["service"].close()
    await transport.shutdown()


def events(response):
    assert response.status_code == 200
    assert response.headers["Content-Type"].startswith("text/event-stream")
    return [
        json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")
    ]


async def start(client, text="Hi", request_id=REQUEST, account=ACCOUNT):
    return await client.post(
        "/api/bots/helper/completions",
        params={"account_id": account},
        json={"text": text, "request_id": request_id},
    )


async def history(client, account=ACCOUNT):
    return await client.get("/api/bots/helper/completions/messages", params={"account_id": account})


async def test_endpoint_stream_persists_history_and_replay_does_not_resend(setup):
    client, state, _ = setup
    response = await start(client)
    output = events(response)
    assert output[-1]["messages"][-1]["text"] == "Hello from the bot"
    assert output[-1]["messages"][-1]["status"] == "complete"
    messages = (await history(client)).json()["items"]
    assert [(m["is_mine"], m["text"]) for m in messages] == [
        (True, "Hi"),
        (False, "Hello from the bot"),
    ]
    assert "provider-secret" not in response.text
    assert len(state["requests"]) == 1
    replay = events(await start(client))
    assert replay[-1]["messages"] == output[-1]["messages"]
    assert len(state["requests"]) == 1
    await start(client, "Next question", "aa342687-bb29-4348-a69d-e3e94dc63588")
    body = json.loads(state["requests"][-1].content)
    assert body["messages"] == [
        {"role": "system", "content": "Answer briefly"},
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello from the bot"},
        {"role": "user", "content": "Next question"},
    ]
    assert body["model"] == "helper-v1" and body["stream"] is True


class HeldStream(httpx2.AsyncByteStream):
    def __init__(self):
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.closed = asyncio.Event()

    async def __aiter__(self):
        yield b'data: {"choices":[{"index":0,"delta":{"content":"First token"},"finish_reason":null}]}\n\n'
        self.entered.set()
        await self.release.wait()
        yield b'data: {"choices":[{"index":0,"delta":{"content":" complete"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

    async def aclose(self):
        self.closed.set()


async def test_a_first_token_is_visible_before_the_provider_finishes_or_sends_another_chunk(setup):
    client, state, auth = setup
    stream = HeldStream()
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, stream=stream
    )
    posting = asyncio.create_task(start(client))
    iterator = None
    try:
        await asyncio.wait_for(stream.entered.wait(), 5)
        service = state["service"]
        account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
        bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
        reply = await service.existing(account, bot, REQUEST)
        iterator = service.events(reply)
        async with asyncio.timeout(1):
            while True:
                frame = await anext(iterator)
                data = next(
                    (
                        json.loads(line[6:])
                        for line in frame.splitlines()
                        if line.startswith("data: ")
                    ),
                    None,
                )
                if data and data["messages"][-1]["text"] == "First token":
                    break
        assert not posting.done()
    finally:
        if iterator is not None:
            await iterator.aclose()
        stream.release.set()
        await asyncio.wait_for(posting, 5)


async def test_a_partial_reply_is_saved_periodically_even_when_no_more_tokens_arrive(setup):
    client, state, auth = setup
    stream = HeldStream()
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, stream=stream
    )
    posting = asyncio.create_task(start(client))
    try:
        await asyncio.wait_for(stream.entered.wait(), 5)
        service = state["service"]
        account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
        bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
        reply = await service.existing(account, bot, REQUEST)
        async with asyncio.timeout(2):
            while True:
                saved = await service.store.get(*reply.key, REQUEST)
                if saved.assistant_text == "First token":
                    break
                await asyncio.sleep(0.05)
        assert not posting.done()
        assert saved.status == "streaming"
    finally:
        stream.release.set()
        await posting


async def test_partial_storage_failure_stops_generation_and_reports_a_safe_terminal_error(
    setup, monkeypatch
):
    from local_runtime.bots.errors import BotError

    client, state, _ = setup
    service = state["manager"].bots
    save = service.store.save

    async def unavailable_partial(turn):
        if turn.status == "streaming" and turn.assistant_text:
            raise BotError(503, "bots_storage_unavailable", "private database details")
        return await save(turn)

    monkeypatch.setattr(service.store, "save", unavailable_partial)
    stream = HeldStream()
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, stream=stream
    )
    posting = asyncio.create_task(start(client))
    try:
        await asyncio.wait_for(stream.entered.wait(), 5)
        async with asyncio.timeout(2):
            response = await asyncio.shield(posting)
        reply = events(response)[-1]["messages"][-1]
        assert (reply["status"], reply["error_code"], reply["text"]) == (
            "error",
            "bots_storage_unavailable",
            "First token",
        )
        assert "private database details" not in response.text
        assert stream.closed.is_set()
    finally:
        stream.release.set()
        await posting


async def test_stop_before_the_producer_starts_finishes_the_turn_and_releases_its_slot(setup):
    client, state, auth = setup
    service = state["manager"].bots
    account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    reply = await service.start(account, bot, "Hi", REQUEST)
    stopped = await service.cancel(reply)
    assert stopped["messages"][-1]["status"] == "cancelled"
    assert len(state["requests"]) == 0
    assert (await history(client)).json()["items"][-1]["status"] == "cancelled"
    output = events(await start(client, "Another message", "80bafcfb-f525-4811-bbff-6e570b8b1448"))
    assert output[-1]["messages"][-1]["status"] == "complete"


async def test_completed_request_replay_does_not_require_provider_credentials(setup, monkeypatch):
    client, state, _ = setup
    first = events(await start(client))
    monkeypatch.delenv("HELPER_API_KEY")
    replay = events(await start(client))
    assert replay[-1]["messages"] == first[-1]["messages"]
    assert len(state["requests"]) == 1


async def test_shutdown_waits_for_a_durable_send_being_admitted_and_interrupts_it(
    setup, monkeypatch
):
    _, state, auth = setup
    service = state["manager"].bots
    account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    entered, release = asyncio.Event(), asyncio.Event()
    begin = service.store.begin

    async def held_begin(*args):
        entered.set()
        await release.wait()
        return await begin(*args)

    monkeypatch.setattr(service.store, "begin", held_begin)
    sending = asyncio.create_task(service.start(account, bot, "Hi", REQUEST))
    await asyncio.wait_for(entered.wait(), 5)
    closing = asyncio.create_task(service.close())
    try:
        await asyncio.sleep(0)
        assert not closing.done(), "shutdown must wait for a send already writing its durable turn"
    finally:
        release.set()
        reply = await sending
        await closing
    assert reply.terminal
    assert reply.turn.status == "interrupted"
    assert not service._replies


async def test_watcher_limit_is_reported_before_stream_headers_and_releases_unused_response(setup):
    from local_runtime.bots.errors import BotError
    from local_runtime.bots.http_router import _completion_response
    from local_runtime.bots.service import MAX_SUBSCRIBERS

    _, state, auth = setup
    service = state["manager"].bots
    account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    reply = await service.start(account, bot, "Hi", REQUEST)
    responses = [_completion_response(service, reply) for _ in range(MAX_SUBSCRIBERS)]
    with pytest.raises(BotError) as error:
        _completion_response(service, reply)
    assert error.value.status == 429

    # A disconnected request can be cancelled before its body iterator starts.
    async def disconnected_receive():
        return {"type": "http.disconnect"}

    async def unused_send(message):
        pass

    await responses.pop()(
        {"type": "http", "asgi": {"spec_version": "2.0"}}, disconnected_receive, unused_send
    )
    replacement = _completion_response(service, reply)
    for response in [*responses, replacement]:
        await response(
            {"type": "http", "asgi": {"spec_version": "2.0"}}, disconnected_receive, unused_send
        )
    assert reply.subscribers == 0


async def test_restart_preserves_completed_history_and_recovers_an_unfinished_reply(setup):
    from dataclasses import replace

    from local_runtime.bots.service import BotCompletionsService

    client, state, auth = setup
    await start(client)
    previous = state["service"]
    await previous.close()
    bot = (await load_bots_config(previous.settings)).find("helper", ACCOUNT)
    orphan_id = "fe1f0a04-4704-4e57-9205-0cbe90168311"
    orphan = await previous.store.begin(
        ACCOUNT, "helper", bot.conversation_key, orphan_id, "Unfinished question", "old-runtime"
    )
    await previous.store.save(replace(orphan, assistant_text="Persisted partial", version=3))
    state["service"] = BotCompletionsService(
        settings=previous.settings, auth=auth, store=previous.store
    )
    recovered = (await history(client)).json()["items"]
    assert [message["text"] for message in recovered] == [
        "Hi",
        "Hello from the bot",
        "Unfinished question",
        "Persisted partial",
    ]
    assert recovered[-1]["status"] == "interrupted"
    # A disconnected renderer may have seen newer, not-yet-saved snapshots.
    assert recovered[-1]["version"] > 20
    await start(client)
    assert len(state["requests"]) == 1, "completed replay after restart never calls the provider"
    retried = events(await start(client, "Unfinished question", orphan_id))[-1]
    assert retried["messages"][-1]["status"] == "complete"
    assert len((await history(client)).json()["items"]) == 4, (
        "retry replaces the interrupted reply rather than adding a turn"
    )


async def test_orphan_recovery_and_retry_retire_newer_volatile_stream_versions(setup):
    from dataclasses import replace

    _, state, auth = setup
    service = state["manager"].bots
    await service.initialize()
    account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    turn = await service.store.begin(
        ACCOUNT, "helper", bot.conversation_key, REQUEST, "Hi", service.owner_id
    )
    await service.store.save(replace(turn, assistant_text="Saved partial", version=3))
    recovered = await service.existing(account, bot, REQUEST)
    assert recovered.turn.status == "interrupted"
    assert recovered.turn.version > 20, "recovery must beat snapshots published since the last save"
    retry_id = "80bfc03f-f8ef-40cb-8c07-acd265888d60"
    pending = await service.store.begin(
        ACCOUNT, "helper", bot.conversation_key, retry_id, "Retry me", service.owner_id
    )
    cancelled = replace(pending, status="cancelled", version=100)
    await service.store.save(cancelled)
    retried = await service.store.begin(
        ACCOUNT, "helper", bot.conversation_key, retry_id, "Retry me", service.owner_id
    )
    assert retried.version > 200, (
        "a retry must retire unpersisted versions from the previous attempt"
    )


async def test_history_pagination_and_provider_context_are_bounded_to_the_configured_account(setup):
    from dataclasses import replace
    from uuid import UUID

    client, state, _ = setup
    service = state["manager"].bots
    state["definition"]["context_turns"] = 2
    state["config"].write_text(json.dumps({"bots": [state["definition"]]}))
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    for index in range(27):
        turn = await service.store.begin(
            ACCOUNT,
            "helper",
            bot.conversation_key,
            str(UUID(int=index + 1)),
            f"Question {index}",
            service.owner_id,
        )
        await service.store.save(
            replace(turn, assistant_text=f"Answer {index}", status="error" if index == 2 else "complete", version=1)
        )
    first = (await history(client)).json()
    assert len(first["items"]) == 50 and first["has_more"]
    assert first["items"][0]["text"] == "Question 2"
    older = (
        await client.get(
            "/api/bots/helper/completions/messages",
            params={"account_id": ACCOUNT, "page_token": first["page_token"]},
        )
    ).json()
    assert [message["text"] for message in older["items"]] == [
        "Question 0",
        "Answer 0",
        "Question 1",
        "Answer 1",
    ]
    assert not older["has_more"]
    # Pagination operates on turns: even a failed answer at the page boundary
    # arrives with its retry prompt, never as an orphaned assistant message.
    assert first["items"][1]["status"] == "error"
    for page in (first, older):
        for message in page["items"]:
            pair = [item for item in page["items"] if item["request_id"] == message["request_id"]]
            assert [item["is_mine"] for item in pair] == [True, False]
    assert (
        await client.get(
            "/api/bots/helper/completions/messages",
            params={"account_id": ACCOUNT, "page_token": "-1"},
        )
    ).status_code == 400
    await start(client, "Next question")
    assert json.loads(state["requests"][-1].content)["messages"] == [
        {"role": "system", "content": "Answer briefly"},
        {"role": "user", "content": "Question 25"},
        {"role": "assistant", "content": "Answer 25"},
        {"role": "user", "content": "Question 26"},
        {"role": "assistant", "content": "Answer 26"},
        {"role": "user", "content": "Next question"},
    ]


async def test_retry_of_an_older_failed_reply_does_not_include_later_conversation_turns(setup):
    client, state, _ = setup
    state["response"] = lambda request: httpx2.Response(503)
    assert events(await start(client))[-1]["messages"][-1]["status"] == "error"
    state["response"] = None
    await start(client, "Later question", "a4b1d719-eb92-4409-b80b-113ccf702e02")
    await start(client)
    assert json.loads(state["requests"][-1].content)["messages"] == [
        {"role": "system", "content": "Answer briefly"},
        {"role": "user", "content": "Hi"},
    ]


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "bots_endpoint_auth"),
        (403, "bots_endpoint_auth"),
        (429, "bots_endpoint_rate_limited"),
        (500, "bots_endpoint_unavailable"),
        (302, "bots_endpoint_unavailable"),
    ],
)
async def test_provider_errors_and_redirects_are_safe_and_explicit_retry_reuses_the_turn(
    setup, status, code
):
    client, state, _ = setup
    state["response"] = lambda request: httpx2.Response(
        status,
        headers={"Location": "https://leak.example.com"},
        text="provider-secret private provider diagnostics",
    )
    failed = events(await start(client))[-1]
    assert failed["messages"][-1]["status"] == "error"
    assert failed["messages"][-1]["error_code"] == code
    assert "provider-secret" not in json.dumps(failed)
    assert len(state["requests"]) == 1
    state["response"] = None
    finished = events(await start(client))[-1]
    assert finished["messages"][-1]["status"] == "complete"
    assert len((await history(client)).json()["items"]) == 2
    assert len(state["requests"]) == 2


async def test_non_streaming_compatible_endpoint_and_omitted_model_are_supported(setup):
    client, state, _ = setup
    state["definition"].pop("model")
    state["config"].write_text(json.dumps({"bots": [state["definition"]]}))
    state["response"] = lambda request: httpx2.Response(
        200,
        json={
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "JSON reply"},
                    "finish_reason": "stop",
                }
            ]
        },
    )
    output = events(await start(client))[-1]
    assert output["messages"][-1]["text"] == "JSON reply"
    assert "model" not in json.loads(state["requests"][-1].content)


async def test_account_isolation_including_the_same_request_uuid(setup):
    client, state, auth = setup
    await start(client)
    auth.account, auth.generation = "bob", 1
    assert (await history(client, account="bob")).json()["items"] == []
    assert (await start(client, account="alice")).status_code == 412
    await start(client, "Bob's question", account="bob")
    assert [m["text"] for m in (await history(client, account="bob")).json()["items"]] == [
        "Bob's question",
        "Hello from the bot",
    ]
    assert json.loads(state["requests"][-1].content)["messages"] == [
        {"role": "system", "content": "Answer briefly"},
        {"role": "user", "content": "Bob's question"},
    ]


async def test_target_changes_do_not_inherit_the_old_bots_context(setup):
    client, state, _ = setup
    await start(client)
    state["definition"]["model"] = "new-bot"
    state["config"].write_text(json.dumps({"bots": [state["definition"]]}))
    assert (await history(client)).json()["items"] == []
    await start(client, "Fresh question")
    assert json.loads(state["requests"][-1].content)["messages"] == [
        {"role": "system", "content": "Answer briefly"},
        {"role": "user", "content": "Fresh question"},
    ]


async def test_concurrent_send_and_conflicting_request_ids_do_not_duplicate_provider_calls(setup):
    client, state, _ = setup
    stream = HeldStream()
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, stream=stream
    )
    posting = asyncio.create_task(start(client))
    try:
        await asyncio.wait_for(stream.entered.wait(), 5)
        conflict = await start(client, "Another question", "80bafcfb-f525-4811-bbff-6e570b8b1448")
        assert conflict.status_code == 409
        assert len(state["requests"]) == 1
    finally:
        stream.release.set()
        await asyncio.wait_for(posting, 5)
    conflict = await start(client, "Changed question")
    assert conflict.status_code == 409
    assert len(state["requests"]) == 1


@pytest.mark.parametrize("change", ["account", "config", "cancel"])
async def test_active_replies_stop_on_owner_change_config_removal_and_explicit_stop(setup, change):
    client, state, auth = setup
    stream = HeldStream()
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, stream=stream
    )
    posting = asyncio.create_task(start(client))
    await asyncio.wait_for(stream.entered.wait(), 5)
    # Provider emission precedes delivery through A2A. Stop only after the
    # partial answer has become observable, which is the text we must retain.
    async with asyncio.timeout(5):
        while (await history(client)).json()["items"][-1]["text"] != "First token":
            await asyncio.sleep(0.01)
    service = state["service"]
    account = await auth.capture_authenticated_account(expected_user_id=ACCOUNT)
    bot = (await load_bots_config(service.settings)).find("helper", ACCOUNT)
    reply = await service.existing(account, bot, REQUEST)
    assert reply.task is not None
    if change == "account":
        auth.generation += 1
    elif change == "config":
        state["config"].write_text('{"bots": []}')
    else:
        stopped = await client.post(
            f"/api/bots/helper/completions/{REQUEST}/cancel", params={"account_id": ACCOUNT}
        )
        assert stopped.status_code == 200
        assert stopped.json()["messages"][-1]["status"] == "cancelled"
    await asyncio.wait_for(stream.closed.wait(), 3)
    await asyncio.wait_for(posting, 5)
    # An old account's subscription closes immediately. Provider cleanup and
    # durable terminal-state publication finish on the owned producer task.
    await asyncio.wait_for(asyncio.shield(reply.task), 5)
    state["config"].write_text(json.dumps({"bots": [state["definition"]]}))
    messages = (await history(client)).json()["items"]
    assert messages[-1]["status"] == "cancelled"
    assert messages[-1]["text"] == "First token"
    assert len(state["requests"]) == 1


@pytest.mark.parametrize(
    "payload",
    [
        "data: {not json}\n\n",
        'data: {"choices":[{"index":0,"delta":{"content":"Partial"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{}]},"finish_reason":"tool_calls"}]}\n\n',
        "data: " + "x" * 300_000,
    ],
)
async def test_invalid_oversized_and_truncated_streams_are_not_marked_complete(setup, payload):
    client, state, _ = setup
    state["response"] = lambda request: httpx2.Response(
        200, headers={"Content-Type": "text/event-stream"}, text=payload
    )
    output = events(await start(client))[-1]
    assert output["messages"][-1]["status"] == "error"
    assert output["messages"][-1]["error_code"] == "bots_endpoint_protocol"
