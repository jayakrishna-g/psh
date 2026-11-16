"""Bots journeys through the real runtime routes and shared HTTP transport."""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx2
import pytest
from local_runtime.deps import get_auth_facade, get_settings
from local_runtime.main import create_runtime_app
from local_runtime.network import http as network
from local_runtime.settings import RuntimeSettings

ACCOUNT = "user-1"
BOT = "helper"


class Auth:
    def __init__(self, *, account=ACCOUNT):
        self.account = account
        self.generation = 1

    async def capture_authenticated_account(self, *, expected_user_id):
        return (
            SimpleNamespace(user_id=self.account, generation=self.generation)
            if self.account and self.account == expected_user_id
            else None
        )

    async def authenticated_account_is_current(self, captured):
        return bool(
            self.account
            and self.account == captured.user_id
            and self.generation == captured.generation
        )


@pytest.fixture
async def upstream(monkeypatch):
    """Record every outbound request; catalog reads must never leave the runtime."""
    seen = []

    async def handler(request):
        seen.append(request)
        return httpx2.Response(500, json={"error": "unexpected egress"})

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    yield seen
    await transport.shutdown()


@pytest.fixture
def bot_config(tmp_path):
    path = tmp_path / "bots.json"
    path.write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": BOT,
                        "name": "Helper",
                        "description": "Company & engineering assistant",
                        "kind": "chat_completions",
                        "endpoint_url": "https://provider.example/v1/chat/completions",
                    }
                ]
            }
        )
    )
    return path


@pytest.fixture
def app(runtime_settings, bot_config):
    # Keep production route composition; the HTTP journey does not need to
    # start workspace workers or MCP servers. Seed the lifespan's transport key.
    settings = RuntimeSettings(**{**runtime_settings.model_dump(), "bots_config_path": bot_config})
    app = create_runtime_app(settings, auth_token="transport-token").other_asgi_app
    app.state.expected_auth_token = "transport-token"
    app.dependency_overrides[get_auth_facade] = lambda: Auth()
    app.dependency_overrides[get_settings] = lambda: settings
    return app


async def call(
    app,
    path="",
    *,
    method="GET",
    body=None,
    authenticated=True,
    account=ACCOUNT,
    query=None,
):
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://runtime"
    ) as client:
        return await client.request(
            method,
            f"/api/bots{path}",
            params={
                "account_id": account,
                **({"query": query} if query is not None else {}),
            },
            json=body,
            headers={"Authorization": "Bearer transport-token"} if authenticated else {},
        )
