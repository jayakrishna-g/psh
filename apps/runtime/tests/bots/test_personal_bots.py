"""Personal A2A entries are durable, account scoped, and usable by bot conversations."""

import asyncio
import json

import httpx2
import pytest
from local_runtime.network import http as network
from tests.bots.test_a2a import CARD, agent_card
from tests.bots.test_completions import REQUEST, events
from tests.bots.test_completions import setup as completion_setup

setup = completion_setup


@pytest.fixture
async def agent(monkeypatch):
    state = {"card": {**agent_card(), "capabilities": {"streaming": False}}}

    async def provider(request):
        # Personal URLs must never receive the runtime's session or environment secrets.
        assert "authorization" not in request.headers
        if request.method == "GET":
            if callback := state.get("after_card"):
                callback()
            return httpx2.Response(200, json=state["card"])
        body = json.loads(request.content)
        return httpx2.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": {
                    "message": {
                        "role": "ROLE_AGENT",
                        "messageId": "answer",
                        "parts": [{"text": "Hello A2A"}],
                    }
                },
            },
        )

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    yield state
    await transport.shutdown()


async def add(client, **overrides):
    return await client.post(
        "/api/bots/personal",
        params={"account_id": "alice"},
        json={"agent_card_url": CARD, **overrides},
    )


async def test_add_persists_in_catalog_and_can_converse_and_remove(setup, agent):
    client, state, _ = setup
    response = await add(client)
    assert response.status_code == 201, response.text
    bot = response.json()
    assert bot["name"] == "Research" and bot["source"] == "personal"
    assert bot["description"] == "Technical research"
    assert "agent_card_url" not in bot
    listing = await client.get("/api/bots", params={"account_id": "alice"})
    assert {item["id"] for item in listing.json()["items"]} == {"helper", bot["id"]}
    reply = await client.post(
        f"/api/bots/{bot['id']}/completions",
        params={"account_id": "alice"},
        json={"text": "Hello", "request_id": REQUEST},
    )
    assert events(reply)[-1]["messages"][-1]["text"] == "Hello A2A"
    # Rebuilding the store from disk must retain the entry.
    from local_runtime.bots.personal import PersonalBotsStore

    store = PersonalBotsStore(state["manager"].bots.settings, "alice")
    assert (await store.load())[0].id == bot["id"]
    removed = await client.delete(f"/api/bots/personal/{bot['id']}", params={"account_id": "alice"})
    assert removed.status_code == 204
    assert await store.load() == []
    assert (
        await client.get(
            f"/api/bots/{bot['id']}/completions/messages", params={"account_id": "alice"}
        )
    ).status_code == 404


async def test_personal_bots_cannot_be_read_or_removed_by_another_account(setup, agent):
    client, _, auth = setup
    response = await add(client)
    assert response.status_code == 201, response.text
    bot_id = response.json()["id"]
    auth.account = "bob"
    listing = await client.get("/api/bots", params={"account_id": "bob"})
    assert bot_id not in {item["id"] for item in listing.json()["items"]}
    assert (
        await client.delete(f"/api/bots/personal/{bot_id}", params={"account_id": "bob"})
    ).status_code == 404
    assert (await add(client)).status_code == 412


async def test_duplicate_urls_and_company_removal_are_rejected(setup, agent):
    client, _, _ = setup
    assert (await add(client, name="My helper", description="My purpose")).status_code == 201
    duplicate = await add(client)
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"]["code"] == "bots_personal_duplicate"
    assert (
        await client.delete("/api/bots/personal/helper", params={"account_id": "alice"})
    ).status_code == 404


@pytest.mark.parametrize(
    "changes",
    [
        {"agent_card_url": "file:///tmp/agent.json"},
        {"agent_card_url": "https://key:secret@example.com/card"},
        {"api_key_env": "HELPER_API_KEY"},
        {"accounts": ["bob"]},
    ],
)
async def test_add_rejects_invalid_urls_and_secret_or_account_injection(setup, changes):
    client, _, _ = setup
    response = await add(client, **changes)
    assert response.status_code == 422


async def test_card_validation_and_account_change_do_not_save(setup, agent):
    client, _, auth = setup
    agent["card"]["supportedInterfaces"] = []
    assert (await add(client)).status_code == 502
    agent["card"] = agent_card()
    agent["after_card"] = lambda: setattr(auth, "generation", 10)
    assert (await add(client)).status_code == 409
    listing = await client.get("/api/bots", params={"account_id": "alice"})
    assert [item["id"] for item in listing.json()["items"]] == ["helper"]


async def test_personal_entries_work_when_hosted_catalog_is_unavailable(setup, agent, monkeypatch):
    from local_runtime.gateway.proxy import GatewayProxy

    client, state, _ = setup
    response = await add(client)
    assert response.status_code == 201, response.text
    state["manager"].bots.settings.bots_config_path = None

    async def unavailable(self, **kwargs):
        raise RuntimeError("catalog down")

    monkeypatch.setattr(GatewayProxy, "request_json", unavailable)
    listing = await client.get("/api/bots", params={"account_id": "alice"})
    assert listing.status_code == 200
    assert [item["id"] for item in listing.json()["items"]] == [response.json()["id"]]


async def test_authenticated_card_is_not_saved_as_an_anonymous_connection(setup, agent):
    client, _, _ = setup
    agent["card"]["securityRequirements"] = [{"schemes": {"apiKey": {"list": []}}}]
    response = await add(client)
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "bots_endpoint_auth"
    # An explicitly anonymous alternative is supported.
    agent["card"]["securityRequirements"].append({"schemes": {}})
    assert (await add(client)).status_code == 201


async def test_parallel_adds_do_not_lose_entries_and_agent_search_finds_them(
    setup, agent, tmp_session_factory
):
    from local_runtime.bots.interactions import BotInteractions
    from local_runtime.bots.request_store import BotRequestStore

    client, state, auth = setup
    responses = await asyncio.gather(
        *(
            add(
                client,
                agent_card_url=f"https://provider.example.com/agent-{index}/card.json",
                name=f"My helper {index}",
                description="Personal research",
            )
            for index in range(3)
        )
    )
    assert [response.status_code for response in responses] == [201, 201, 201]
    service = state["manager"].bots
    interactions = BotInteractions(
        settings=service.settings,
        auth=auth,
        completions=service,
        store=BotRequestStore(tmp_session_factory),
    )
    results = await interactions.search("alice", "Personal research")
    assert {bot["name"] for bot in results} == {"My helper 0", "My helper 1", "My helper 2"}
    assert all(bot["source"] == "personal" for bot in results)
