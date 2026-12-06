"""The compatibility completion provider is behind the same A2A boundary."""

import json

import httpx2
from tests.bots.test_completions import events, start
from tests.bots.test_completions import setup as completion_setup

setup = completion_setup



async def test_completion_provider_is_wrapped_before_cairnly_sends_a_message(setup, monkeypatch):
    client, _, _ = setup
    calls = []
    original = httpx2.AsyncClient.send

    async def observe(client, request, *args, **kwargs):
        if request.method == "POST":
            body = json.loads(await request.aread())
            if body.get("jsonrpc") == "2.0":
                calls.append(body["method"])
        return await original(client, request, *args, **kwargs)

    monkeypatch.setattr(httpx2.AsyncClient, "send", observe)
    response = await start(client, "Hello")
    final = events(response)[-1]["messages"][-1]
    assert final["text"] == "Hello from the bot"
    assert final["status"] == "complete"
    assert "SendStreamingMessage" in calls
