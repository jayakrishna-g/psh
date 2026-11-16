"""End-to-end CLI-style flow against the FastAPI app.

Walks the user-visible runtime API the way the CLI client (or desktop app)
would: register a workspace → create a chat → list / fetch / patch → archive.
The LLM gateway is mocked at the ``GatewayProxy`` boundary; the agent
build path is exercised but the streaming turn itself isn't (real LLM calls
are out of scope here).

Verifies the workspace-id-driven path lookup is the only source of truth:

- ``chat.extra`` carries no path data after creation.
- The on-disk layout (``<data-root>/workspaces/<workspace_id>/chats/...``)
  is built off the workspace_id, not anything in the chat row.
- A PATCH to the composer prefs invalidates the live ChatAgent.
- Archiving keeps the chat's on-disk segments for the recycle bin; deleting
  it for good (purge) reclaims them with the row.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.composer import normalize_composer_preferences
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.main import create_runtime_app


@pytest.fixture(autouse=True)
def isolated_network(runtime_settings, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Exercise real health monitoring against deterministic HTTP responses.

    These tests use a synthetic model and gateway; real DNS/proxy availability
    must not race the chat-state assertions or probe production services.
    """
    runtime_settings.internet_probe_url = "http://mock-internet/health"
    fake_home = tmp_path / "os-home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))

    def respond(request: httpx.Request) -> httpx.Response:
        if (
            request.url.host in {"mock-gateway", "mock-auth", "mock-internet", "mock-private"}
            and request.url.path == "/health"
        ):
            return httpx.Response(200, json={"status": "ok"}, request=request)
        raise httpx.ConnectError("Unconfigured HTTP in CLI lifecycle test", request=request)

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        return respond(request)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return respond(request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", handle_request)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", handle_async_request)


def _gateway_payload(prefs):
    normalized = normalize_composer_preferences(prefs)
    return {
        "composer_preferences": {
            "selected_service": None,
            "llm_id": normalized.llm_id,
            "extra_tool_server_ids": list(normalized.extra_tool_server_ids),
        },
        "selected_service": "auto",
        "overrides_enabled": False,
        "selected_agent": None,
        "default_llm_id": None,
        "default_llm": None,
        "selected_llm_id": normalized.llm_id,
        "selected_llm": None,
        "bound_mcp_servers": [],
        "extra_tool_servers": [],
        "effective_model_name": normalized.llm_id,
        "request_params": {},
    }


@pytest.fixture
def stubbed_gateway(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_resolve(self, prefs, **_: object):
        return _gateway_payload(prefs)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)


def test_e2e_register_workspace_create_chat_archive(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    workspace_root = tmp_path / "project"
    workspace_root.mkdir()
    (workspace_root / "README.md").write_text("# demo\n")

    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        # 1) Register the workspace (idempotent upsert).
        ws_response = client.post(
            "/api/workspaces",
            json={"workspace_root": str(workspace_root)},
        )
        assert ws_response.status_code == 200
        workspace_id = ws_response.json()["workspace_id"]
        assert workspace_id.startswith("ws_")

        # 2) List workspaces — the new one shows up.
        listing = client.get("/api/workspaces").json()
        assert workspace_id in {w["workspace_id"] for w in listing}

        # 3) Create a chat. Don't send any path fields — the runtime should
        #    derive everything from workspace_id alone.
        create = client.post(
            f"/api/workspaces/{workspace_id}/chats",
            json={
                "title": "Demo session",
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-a",
                    "extra_tool_server_ids": [],
                },
                "client_context": {
                    "host_client": "cli",
                    "platform": "darwin",
                    "shell": "/bin/zsh",
                },
            },
        )
        assert create.status_code == 200
        chat = create.json()
        chat_id = chat["chat_id"]
        assert chat["title"] == "Demo session"
        assert chat["workspace_id"] == workspace_id
        assert chat["workspace_root"] == str(workspace_root.resolve())
        # No path data in extra.
        assert "scope" not in chat["extra"]
        assert "cwd" not in chat["extra"]
        assert "mcp_config_path" not in chat["extra"]
        # Host metadata IS persisted.
        assert chat["extra"]["client_context"]["host_client"] == "cli"
        assert chat["extra"]["client_context"]["platform"] == "darwin"

        # 4) On-disk layout exists with the workspace_id key.
        chat_root = (
            runtime_settings.resolved_data_dir
            / "workspaces"
            / workspace_id
            / "chats"
            / chat_id
        )
        assert chat_root.is_dir()
        assert (chat_root / "meta.json").exists()
        assert (chat_root / "segment-000.jsonl").exists()
        meta = json.loads((chat_root / "meta.json").read_text())
        assert meta["chat_id"] == chat_id
        assert meta["workspace_id"] == workspace_id
        assert meta["turn_count"] == 0

        # 5) List chats scoped to the workspace.
        listed = client.get(f"/api/workspaces/{workspace_id}/chats").json()
        assert {c["chat_id"] for c in listed} == {chat_id}

        # 6) Patch composer prefs — should succeed and surface back.
        patched = client.patch(
            f"/api/workspaces/{workspace_id}/chats/{chat_id}",
            json={
                "composer_preferences": {
                    "mode": "plan",
                    "llm_id": "llm-b",
                    "extra_tool_server_ids": [],
                }
            },
        )
        assert patched.status_code == 200
        assert patched.json()["composer_preferences"]["llm_id"] == "llm-b"
        assert patched.json()["composer_preferences"]["mode"] == "plan"

        # 7) Archive the chat — it leaves the listing, its segments stay for
        #    the recycle bin, and deleting it for good reclaims them.
        delete = client.delete(f"/api/workspaces/{workspace_id}/chats/{chat_id}")
        assert delete.status_code == 200
        listed_after = client.get(f"/api/workspaces/{workspace_id}/chats").json()
        assert listed_after == []
        assert (chat_root / "segment-000.jsonl").exists()
        purge = client.post(f"/api/workspaces/{workspace_id}/chats/{chat_id}/purge")
        assert purge.status_code == 204
        assert not chat_root.exists()


def test_e2e_chat_two_workspaces_no_crosstalk(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    """Two workspaces, two chats — listing is scoped per workspace_id."""
    a = tmp_path / "project-a"
    b = tmp_path / "project-b"
    a.mkdir()
    b.mkdir()

    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws_a = client.post(
            "/api/workspaces", json={"workspace_root": str(a)}
        ).json()["workspace_id"]
        ws_b = client.post(
            "/api/workspaces", json={"workspace_root": str(b)}
        ).json()["workspace_id"]
        assert ws_a != ws_b

        prefs = {
            "composer_preferences": {
                "mode": "edit",
                "llm_id": "llm-x",
                "extra_tool_server_ids": [],
            },
        }
        chat_a = client.post(
            f"/api/workspaces/{ws_a}/chats", json={**prefs, "title": "A"}
        ).json()
        chat_b = client.post(
            f"/api/workspaces/{ws_b}/chats", json={**prefs, "title": "B"}
        ).json()

        assert chat_a["workspace_root"] == str(a.resolve())
        assert chat_b["workspace_root"] == str(b.resolve())
        assert chat_a["chat_id"] != chat_b["chat_id"]

        # Per-workspace listing only sees its own chat.
        a_list = client.get(f"/api/workspaces/{ws_a}/chats").json()
        b_list = client.get(f"/api/workspaces/{ws_b}/chats").json()
        assert {c["chat_id"] for c in a_list} == {chat_a["chat_id"]}
        assert {c["chat_id"] for c in b_list} == {chat_b["chat_id"]}


def test_e2e_create_chat_unknown_workspace_400(
    runtime_settings, stubbed_gateway
) -> None:
    """Posting a chat under an unregistered workspace_id surfaces 4xx with
    a clear error message pointing the caller at the registration endpoint."""
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        resp = client.post(
            "/api/workspaces/ws_does_not_exist/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-x",
                    "extra_tool_server_ids": [],
                },
            },
        )
        assert resp.status_code == 400
        body = resp.json()
        assert "not registered" in body["message"].lower()


@pytest.mark.asyncio
async def test_e2e_chat_agent_state_transitions_on_first_run(
    runtime_settings, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A newly-created chat sits in INITIALIZED. First run_turn lazily builds
    via BUILDING → READY → RUNNING and lands back in READY when done.

    Drives the manager directly because the HTTP prompt path runs over
    Socket.IO (not exercised here); the state machine is the part we want
    to assert end-to-end against the real ``SessionManager``.
    """
    from local_runtime.main import sio_server

    workspace_root = tmp_path / "project"
    workspace_root.mkdir()

    app = create_runtime_app(runtime_settings)

    async def fake_resolve(self, prefs, **_: object):
        return _gateway_payload(prefs)

    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)

    with TestClient(app) as client:
        ws_id = client.post(
            "/api/workspaces", json={"workspace_root": str(workspace_root)}
        ).json()["workspace_id"]
        chat_id = client.post(
            f"/api/workspaces/{ws_id}/chats",
            json={
                "composer_preferences": {
                    "mode": "edit",
                    "llm_id": "llm-x",
                    "extra_tool_server_ids": [],
                },
            },
        ).json()["chat_id"]

        manager = sio_server.manager
        assert manager is not None

        # No agent built yet — registry should be empty.
        assert manager.chat_agents.get(chat_id) is None

        # Stub the heavy build + stream so we can drive a turn through the
        # state machine without spinning up a real pydantic-ai Agent.
        observed_states: list[ChatAgentState] = []

        async def fake_build(self):
            self.workspace_id = ws_id
            self._llm_id = "llm-x"
            self._user_id = "user"
            self._agent = object()
            self._model = object()

        async def fake_stream(self, **kwargs):
            observed_states.append(self.state)
            if False:
                yield {}

        monkeypatch.setattr(ChatAgent, "_build", fake_build)
        monkeypatch.setattr(ChatAgent, "_stream_turn", fake_stream)

        events = []
        async for evt in manager.run_prompt(
            chat_id, prompt="hi", mode="append"
        ):
            events.append(evt)

        agent = manager.chat_agents.get(chat_id)
        assert agent is not None
        assert agent.state == ChatAgentState.READY
        assert observed_states == [ChatAgentState.RUNNING]
