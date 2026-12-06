"""A2A interoperability through real bot routes, SQLite, and controlled egress."""

import asyncio
import json

import httpx2
import pytest
from local_runtime.network import http as network
from tests.bots.test_completions import ACCOUNT, REQUEST, events, start
from tests.bots.test_completions import setup as completion_setup

setup = completion_setup


CARD = "https://provider.example.com/.well-known/agent-card.json"
RPC = "https://provider.example.com/a2a"


def agent_card(url=RPC):
    return {
        "name": "Research",
        "description": "Technical research",
        "version": "1.0.0",
        "supportedInterfaces": [
            {"url": url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}
        ],
        "capabilities": {"streaming": True},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [
            {
                "id": "research",
                "name": "Research",
                "description": "Answers questions",
                "tags": ["research"],
            }
        ],
    }


async def install_agent(setup, monkeypatch, *, url=RPC):
    client, state, auth = setup
    definition = {
        "id": "helper",
        "name": "Research",
        "description": "Technical research",
        "kind": "a2a",
        "agent_card_url": CARD,
        "api_key_env": "HELPER_API_KEY",
    }
    state["config"].write_text(json.dumps({"bots": [definition]}))
    calls = []

    async def provider(request):
        calls.append(request)
        assert request.headers["Authorization"] == "Bearer provider-secret"
        assert not any(key.lower().startswith("x-cairnly") for key in request.headers)
        if request.method == "GET":
            assert str(request.url) == CARD
            if state.get("a2a_after_card"):
                state["a2a_after_card"]()
            return httpx2.Response(200, json=agent_card(url))
        assert str(request.url) == RPC
        body = json.loads(request.content)
        if state.get("a2a_response"):
            return state["a2a_response"](request, body)
        assert body["method"] == "SendStreamingMessage"
        assert body["params"]["message"]["role"] == "ROLE_USER"
        assert body["params"]["message"]["parts"] == [{"text": "Hello"}]
        if len([call for call in calls if call.method == "POST"]) > 1:
            assert body["params"]["message"]["contextId"] == "remote-context"
        frames = [
            {
                "task": {
                    "id": "remote-task",
                    "contextId": "remote-context",
                    "status": {"state": "TASK_STATE_WORKING"},
                }
            },
            {
                "artifactUpdate": {
                    "taskId": "remote-task",
                    "contextId": "remote-context",
                    "artifact": {"artifactId": "answer", "parts": [{"text": "Hello "}]},
                }
            },
            {
                "artifactUpdate": {
                    "taskId": "remote-task",
                    "contextId": "remote-context",
                    "append": True,
                    "artifact": {"artifactId": "answer", "parts": [{"text": "A2A"}]},
                }
            },
            {
                "statusUpdate": {
                    "taskId": "remote-task",
                    "contextId": "remote-context",
                    "status": {"state": "TASK_STATE_COMPLETED"},
                }
            },
        ]
        return httpx2.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            text="".join(
                "data: "
                + json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": frame})
                + "\n\n"
                for frame in frames
            ),
        )

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    return client, state, auth, calls, transport


async def test_a2a_agent_streams_artifacts_into_persisted_bot_conversation(setup, monkeypatch):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)
    try:
        response = await start(client, "Hello")
        snapshots = events(response)
        final = snapshots[-1]["messages"][-1]
        assert final["status"] == "complete", response.text
        assert final["text"] == "Hello A2A"
        assert len([call for call in calls if call.method == "POST"]) == 1
        history = await client.get(
            "/api/bots/helper/completions/messages", params={"account_id": ACCOUNT}
        )
        assert history.json()["items"][-1]["text"] == "Hello A2A"
    finally:
        await transport.shutdown()


@pytest.mark.parametrize("url", ["https://other.example/a2a", "https://provider.example.com:0/a2a"])
async def test_a2a_card_cannot_redirect_runtime_credentials_to_another_origin(
    setup, monkeypatch, url
):
    client, _, _, calls, transport = await install_agent(setup, monkeypatch, url=url)
    try:
        response = await start(client, "Hello")
        final = events(response)[-1]["messages"][-1]
        assert final["status"] == "error"
        assert not [call for call in calls if call.method == "POST"]
    finally:
        await transport.shutdown()


async def test_a2a_context_survives_restarting_the_reply_service(setup, monkeypatch):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)
    try:
        assert events(await start(client, "Hello"))[-1]["messages"][-1]["status"] == "complete"
        await state["service"].close()
        state["service"] = None
        next_id = "9d997daf-92db-4a39-9778-e442aec706fb"
        final = events(await start(client, "Hello", request_id=next_id))[-1]["messages"][-1]
        assert final["status"] == "complete"
        assert len([call for call in calls if call.method == "POST"]) == 2
    finally:
        await transport.shutdown()


async def test_account_change_during_card_discovery_prevents_sending_to_the_agent(
    setup, monkeypatch
):
    client, state, auth, calls, transport = await install_agent(setup, monkeypatch)
    state["a2a_after_card"] = lambda: setattr(auth, "account", "bob")
    try:
        await start(client, "Hello")
        async with asyncio.timeout(3):
            await asyncio.gather(
                *(reply.task for reply in state["service"]._replies.values()),
                return_exceptions=True,
            )
        assert not [call for call in calls if call.method == "POST"]
    finally:
        await transport.shutdown()


async def test_stop_requests_cancellation_of_the_remote_a2a_task(setup, monkeypatch):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)
    entered, release = asyncio.Event(), asyncio.Event()

    class Stream(httpx2.AsyncByteStream):
        async def __aiter__(self):
            yield (
                "data: "
                + json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": state["rpc_id"],
                        "result": {
                            "task": {
                                "id": "remote-task",
                                "contextId": "remote-context",
                                "status": {"state": "TASK_STATE_WORKING"},
                            }
                        },
                    }
                )
                + "\n\n"
            ).encode()
            entered.set()
            await release.wait()

    def response(request, body):
        if body["method"] == "CancelTask":
            release.set()
            return httpx2.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "id": "remote-task",
                        "contextId": "remote-context",
                        "status": {"state": "TASK_STATE_CANCELED"},
                    },
                },
            )
        state["rpc_id"] = body["id"]
        return httpx2.Response(200, headers={"Content-Type": "text/event-stream"}, stream=Stream())

    state["a2a_response"] = response
    posting = asyncio.create_task(start(client, "Hello"))
    try:
        async with asyncio.timeout(5):
            await entered.wait()
            cancelled = await client.post(
                f"/api/bots/helper/completions/{REQUEST}/cancel", params={"account_id": ACCOUNT}
            )
            assert cancelled.status_code == 200, cancelled.text
            await posting
        methods = [json.loads(call.content)["method"] for call in calls if call.method == "POST"]
        assert methods.count("CancelTask") == 1
        assert methods.count("SendStreamingMessage") == 1
    finally:
        release.set()
        await asyncio.gather(posting, return_exceptions=True)
        await transport.shutdown()


def rpc_response(body, result):
    return httpx2.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})


def stream_response(body, frames):
    return httpx2.Response(
        200,
        headers={"Content-Type": "text/event-stream"},
        text="".join(
            "data: " + json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": frame}) + "\n\n"
            for frame in frames
        ),
    )


def task(state, text=""):
    return {
        "id": "remote-task",
        "contextId": "remote-context",
        "status": {"state": state},
        "artifacts": [{"artifactId": "answer", "parts": [{"text": text}]}] if text else [],
    }


async def test_retry_after_restart_reads_the_saved_remote_task_without_resending(
    setup, monkeypatch
):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)
    recovering = False

    def response(request, body):
        if body["method"] == "GetTask":
            if not recovering:
                return httpx2.Response(503)
            assert body["params"]["id"] == "remote-task"
            return rpc_response(body, task("TASK_STATE_COMPLETED", "Recovered answer"))
        return stream_response(body, [{"task": task("TASK_STATE_WORKING", "Partial answer")}])

    state["a2a_response"] = response
    try:
        first = events(await start(client, "Hello"))[-1]["messages"][-1]
        assert first["status"] == "error" and first["text"] == "Partial answer"
        await state["service"].close()
        state["service"] = None
        recovering = True
        final = events(await start(client, "Hello"))[-1]["messages"][-1]
        assert final["status"] == "complete" and final["text"] == "Recovered answer"
        methods = [json.loads(call.content)["method"] for call in calls if call.method == "POST"]
        assert methods == ["SendStreamingMessage", "GetTask", "GetTask"]
    finally:
        await transport.shutdown()


async def test_uncertain_delivery_without_a_task_id_is_not_resent_after_restart(setup, monkeypatch):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)

    def response(request, body):
        raise httpx2.ReadTimeout("Connection lost after delivery", request=request)

    state["a2a_response"] = response
    try:
        assert events(await start(client, "Hello"))[-1]["messages"][-1]["status"] == "error"
        await state["service"].close()
        state["service"] = None
        final = events(await start(client, "Hello"))[-1]["messages"][-1]
        assert final["error_code"] == "bots_delivery_unknown"
        assert len([call for call in calls if call.method == "POST"]) == 1
    finally:
        await transport.shutdown()


async def test_artifact_replacement_discards_the_previous_draft(setup, monkeypatch):
    client, state, _, _, transport = await install_agent(setup, monkeypatch)
    state["a2a_response"] = lambda request, body: stream_response(
        body,
        [
            {"task": task("TASK_STATE_WORKING", "Old draft")},
            {
                "artifactUpdate": {
                    "taskId": "remote-task",
                    "contextId": "remote-context",
                    "append": False,
                    "artifact": {"artifactId": "answer", "parts": [{"text": "Corrected answer"}]},
                }
            },
            {
                "statusUpdate": {
                    "taskId": "remote-task",
                    "contextId": "remote-context",
                    "status": {"state": "TASK_STATE_COMPLETED"},
                }
            },
        ],
    )
    try:
        final = events(await start(client, "Hello"))[-1]["messages"][-1]
        assert final["status"] == "complete" and final["text"] == "Corrected answer"
    finally:
        await transport.shutdown()


@pytest.mark.parametrize("required", ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"])
async def test_followup_retains_the_task_and_context_when_an_agent_requires_input(
    setup, monkeypatch, required
):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)

    def response(request, body):
        message = body["params"]["message"]
        if message["parts"] == [{"text": "Hello"}]:
            waiting = task(required)
            waiting["status"]["message"] = {
                "role": "ROLE_AGENT",
                "parts": [{"text": "More information needed"}],
            }
            return stream_response(body, [{"task": waiting}])
        assert message["taskId"] == "remote-task" and message["contextId"] == "remote-context"
        return stream_response(
            body, [{"task": task("TASK_STATE_COMPLETED", "Thanks for the details")}]
        )

    state["a2a_response"] = response
    try:
        first = events(await start(client, "Hello"))[-1]["messages"][-1]
        assert first["status"] != "complete" and first["text"] == "More information needed"
        await state["service"].close()
        state["service"] = None
        final = events(
            await start(client, "Details", request_id="9d997daf-92db-4a39-9778-e442aec706fb")
        )[-1]["messages"][-1]
        assert final["status"] == "complete" and final["text"] == "Thanks for the details"
        assert len([call for call in calls if call.method == "POST"]) == 2
    finally:
        await transport.shutdown()


async def test_cancellation_refusal_keeps_the_original_reply_readable(setup, monkeypatch):
    client, state, _, calls, transport = await install_agent(setup, monkeypatch)
    entered, release = asyncio.Event(), asyncio.Event()

    class Stream(httpx2.AsyncByteStream):
        async def __aiter__(self):
            yield (
                "data: "
                + json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": state["rpc_id"],
                        "result": {"task": task("TASK_STATE_WORKING", "Partial")},
                    }
                )
                + "\n\n"
            ).encode()
            entered.set()
            await release.wait()
            yield (
                "data: "
                + json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": state["rpc_id"],
                        "result": {"task": task("TASK_STATE_COMPLETED", "Final answer")},
                    }
                )
                + "\n\n"
            ).encode()

    def response(request, body):
        if body["method"] == "CancelTask":
            return rpc_response(body, task("TASK_STATE_WORKING"))
        state["rpc_id"] = body["id"]
        return httpx2.Response(200, headers={"Content-Type": "text/event-stream"}, stream=Stream())

    state["a2a_response"] = response
    posting = asyncio.create_task(start(client, "Hello"))
    try:
        async with asyncio.timeout(5):
            await entered.wait()
            cancelled = await client.post(
                f"/api/bots/helper/completions/{REQUEST}/cancel", params={"account_id": ACCOUNT}
            )
            assert cancelled.status_code == 409 and "bots_a2a_cancel_rejected" in cancelled.text
            assert not posting.done()
            release.set()
            final = events(await posting)[-1]["messages"][-1]
            assert final["status"] == "complete" and final["text"] == "Final answer"
        assert len([call for call in calls if call.method == "POST"]) == 2
    finally:
        release.set()
        await asyncio.gather(posting, return_exceptions=True)
        await transport.shutdown()


async def test_concurrent_agent_replay_claim_starts_only_one_reply(setup, monkeypatch):
    from local_runtime.bots.interactions import BotInteractions
    from local_runtime.bots.request_store import BotRequestStore

    _, state, auth, calls, transport = await install_agent(setup, monkeypatch)
    completion = state["manager"].bots
    store = BotRequestStore(completion.store._sf)
    interactions = BotInteractions(
        settings=completion.settings, auth=auth, completions=completion, store=store
    )
    original = store.reserve
    reserved, release = asyncio.Event(), asyncio.Event()

    async def reserve(*args):
        result = await original(*args)
        if result[1]:
            reserved.set()
            await release.wait()
        return result

    monkeypatch.setattr(store, "reserve", reserve)
    first = asyncio.create_task(interactions.request(ACCOUNT, "helper", "Hello", REQUEST))
    try:
        async with asyncio.timeout(5):
            await reserved.wait()
            replay = await interactions.request(ACCOUNT, "helper", "Hello", REQUEST)
            assert replay["status"] in {"streaming", "complete"}, replay
            release.set()
            assert (await first)["request_id"] == REQUEST
            final = await interactions.response(ACCOUNT, "helper", REQUEST, wait_seconds=2)
            assert final["status"] == "complete"
        assert len([call for call in calls if call.method == "POST"]) == 1
    finally:
        release.set()
        await asyncio.gather(first, return_exceptions=True)
        await transport.shutdown()
