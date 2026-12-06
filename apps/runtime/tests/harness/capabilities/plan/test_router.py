"""Plan endpoint behavior — list / get / accept / feedback."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from local_runtime.acp.registry import HarnessRegistry
from local_runtime.composer import normalize_composer_preferences
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.main import create_runtime_app
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore


def _gateway_payload(prefs):
    n = normalize_composer_preferences(prefs)
    return {
        "composer_preferences": {
            "selected_service": None,
            "llm_id": n.llm_id,
            "extra_tool_server_ids": list(n.extra_tool_server_ids),
        },
        "selected_service": "auto",
        "overrides_enabled": False,
        "selected_agent": None,
        "default_llm_id": None,
        "default_llm": None,
        "selected_llm_id": n.llm_id,
        "selected_llm": None,
        "bound_mcp_servers": [],
        "extra_tool_servers": [],
        "effective_model_name": n.llm_id,
        "request_params": {},
    }


@pytest.fixture
def stubbed_gateway(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_resolve(self, prefs, **_: object):
        return _gateway_payload(prefs)
    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", fake_resolve)


def _make_chat(client: TestClient, runtime_settings, tmp_path: Path) -> tuple[str, str]:
    workspace_root = tmp_path / "ws"
    workspace_root.mkdir()
    ws = client.post(
        "/api/workspaces", json={"workspace_root": str(workspace_root)}
    ).json()["workspace_id"]
    chat = client.post(
        f"/api/workspaces/{ws}/chats",
        json={
            "title": "test",
            "composer_preferences": {"mode": "plan", "llm_id": "x", "extra_tool_server_ids": []},
        },
    ).json()
    return ws, chat["chat_id"]


def _write_plan_file(
    runtime_settings, ws_id: str, chat_id: str, slug: str, name: str, body: str
) -> None:
    """Helper: write a plan file directly + flip meta active_plan, since
    these tests don't run the agent loop (no real `write_plan` call)."""
    from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
    from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore

    plans = PlanStore(runtime_settings.resolved_data_dir)
    plans.write(workspace_id=ws_id, chat_id=chat_id, name=name, content=body)
    meta = ChatMetaStore(runtime_settings.resolved_data_dir)
    meta.set_active_plan(workspace_id=ws_id, chat_id=chat_id, slug=slug)


def test_list_and_get_plan(runtime_settings, stubbed_gateway, tmp_path: Path) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )

        listing = client.get(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans"
        ).json()
        assert any(p["slug"] == "plan_a" and p["is_active"] for p in listing)

        detail = client.get(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/plan_a"
        ).json()
        assert detail["slug"] == "plan_a"
        assert detail["name"] == "Plan A"
        assert detail["is_active"] is True
        assert "Do A." in detail["content"]


def test_accept_plan_returns_canned_prompt_and_flips_mode(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )
        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/accept",
            json={"plan_slug": "plan_a"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["plan_slug"] == "plan_a"
        assert body["harness_mode"] == "edit"
        assert "plan_a" in body["next_prompt"]
        assert "start working" in body["next_prompt"].lower()

        # Mode is now 'edit' on the chat row.
        chat_again = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert chat_again["composer_preferences"]["mode"] == "edit"


def test_accept_plan_can_hand_the_chat_to_another_agent(
    runtime_settings, stubbed_gateway, tmp_path: Path, monkeypatch
) -> None:
    app = create_runtime_app(runtime_settings)
    monkeypatch.setattr(HarnessRegistry, "list", lambda self: [
        SimpleNamespace(id="codex", available=True),
        SimpleNamespace(id="claude", available=False),
    ])
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )
        url = f"/api/workspaces/{ws}/chats/{chat_id}/plans/accept"
        # An agent that cannot run leaves the plan waiting for review.
        for agent in ("claude", "nobody"):
            refused = client.post(url, json={"plan_slug": "plan_a", "harness_id": agent})
            assert refused.status_code == 422
        chat = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert chat["composer_preferences"].get("harness_id") in (None, "cairnly")

        resp = client.post(url, json={"plan_slug": "plan_a", "harness_id": "codex"})
        assert resp.status_code == 200 and resp.json()["harness_id"] == "codex"
        prefs = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()["composer_preferences"]
        assert prefs["harness_id"] == "codex" and prefs["mode"] == "edit"
        assert prefs["harness_options"] == {"mode": "default"}
        # Each way of accepting is the agent's own mode, not Cairnly's.
        resp = client.post(url, json={"plan_slug": "plan_a", "auto_mode": True})
        assert resp.json()["harness_options"] == {"mode": "auto-review"}
        assert resp.json()["auto_mode"] is False
        resp = client.post(url, json={"plan_slug": "plan_a", "harness_mode": "dangerous-edit"})
        assert resp.json()["harness_options"] == {"mode": "full-access"}
        # An external agent's next turn is sent the plan; Cairnly's reads the active one.
        meta = ChatMetadataFileStore(runtime_settings.resolved_data_dir)
        assert meta.load(workspace_id=ws, chat_id=chat_id).accepted_plan_slug == "plan_a"

        # Cairnly's harness needs a model, which a chat on an external agent lacks.
        resp = client.post(
            url, json={"plan_slug": "plan_a", "harness_id": "cairnly", "llm_id": "some-model"}
        )
        assert resp.status_code == 422  # Not offered by this stubbed list.
        monkeypatch.setattr(HarnessRegistry, "list", lambda self: [
            SimpleNamespace(id="cairnly", available=True),
        ])
        resp = client.post(
            url, json={"plan_slug": "plan_a", "harness_id": "cairnly", "llm_id": "some-model"}
        )
        prefs = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()["composer_preferences"]
        assert prefs["harness_id"] == "cairnly" and prefs["llm_id"] == "some-model"
        resp = client.post(url, json={"plan_slug": "plan_a", "auto_mode": True})
        assert resp.json()["auto_mode"] is True and resp.json()["harness_mode"] == "edit"
        assert meta.load(workspace_id=ws, chat_id=chat_id).accepted_plan_slug is None


def test_accept_plan_can_persist_bypass_permissions_mode(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )

        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/accept",
            json={
                "plan_slug": "plan_a",
                "harness_mode": "dangerous-edit",
            },
        )

        assert resp.status_code == 200
        assert resp.json()["harness_mode"] == "dangerous-edit"
        chat_again = client.get(f"/api/workspaces/{ws}/chats/{chat_id}").json()
        assert chat_again["composer_preferences"]["mode"] == "dangerous-edit"


def test_accept_plan_rejects_unknown_implementation_mode(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )

        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/accept",
            json={
                "plan_slug": "plan_a",
                "harness_mode": "plan",
            },
        )

        assert resp.status_code == 422


def test_request_plan_feedback_returns_canned_prompt(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )
        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/plan_a/feedback",
            json={"feedback": "use composition not inheritance"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["plan_slug"] == "plan_a"
        assert body["harness_mode"] == "plan"
        assert "use composition not inheritance" in body["next_prompt"]
        assert body["next_prompt"].lower().startswith("user wants these changes")


def test_unknown_plan_returns_404(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/accept",
            json={"plan_slug": "ghost"},
        )
        assert resp.status_code == 404


def test_empty_feedback_rejected(
    runtime_settings, stubbed_gateway, tmp_path: Path
) -> None:
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        ws, chat_id = _make_chat(client, runtime_settings, tmp_path)
        _write_plan_file(
            runtime_settings, ws, chat_id,
            slug="plan_a", name="Plan A", body="Do A.",
        )
        resp = client.post(
            f"/api/workspaces/{ws}/chats/{chat_id}/plans/plan_a/feedback",
            json={"feedback": "   "},
        )
        assert resp.status_code == 400
