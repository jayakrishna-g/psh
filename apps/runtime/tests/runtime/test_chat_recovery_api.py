"""HTTP contract for the explicit Settings chat-recovery action."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from local_runtime.main import create_runtime_app


def _write_missing_chat(data_root: Path, workspace_id: str) -> None:
    folder = data_root / "workspaces" / workspace_id / "chats" / "chat-old"
    folder.mkdir(parents=True)
    (folder / "meta.json").write_text(
        json.dumps(
            {
                "chat_id": "chat-old",
                "workspace_id": workspace_id,
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-02T00:00:00+00:00",
            }
        ),
        encoding="utf-8",
    )
    (folder / "segment-000.jsonl").write_text(
        json.dumps(
            {
                "kind": "model_message",
                "id": "msg-old",
                "ts": "2026-01-01T00:00:01+00:00",
                "payload": {
                    "kind": "request",
                    "parts": [{"part_kind": "user-prompt", "content": "Old visible chat"}],
                },
            }
        )
        + "\n",
        encoding="utf-8",
    )


def test_chat_recovery_status_and_run_are_explicit(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = client.post(
            "/api/workspaces",
            json={
                "workspace_root": str(runtime_settings.default_cwd),
                "workspace_key": "local://test",
            },
        ).json()["workspace_id"]
        _write_missing_chat(runtime_settings.resolved_data_dir, workspace_id)

        request = {
            "workspaces": [
                {
                    "workspace_id": workspace_id,
                    "workspace_root": str(runtime_settings.default_cwd),
                    "workspace_key": "local://test",
                }
            ]
        }
        status = client.post("/api/chat-recovery/status", json=request)
        assert status.status_code == 200
        assert status.json()["missing_chat_count"] == 1

        # Status never changes the database; only the explicit POST backfills.
        before = client.get(f"/api/workspaces/{workspace_id}/chats").json()
        assert all(chat["chat_id"] != "chat-old" for chat in before)

        recovered = client.post("/api/chat-recovery/run", json=request)
        assert recovered.status_code == 200
        assert recovered.json()["recovered_chat_count"] == 1
        assert recovered.json()["status"]["in_sync"] is True

        after = client.get(f"/api/workspaces/{workspace_id}/chats").json()
        assert (
            next(chat for chat in after if chat["chat_id"] == "chat-old")["title"]
            == "Old visible chat"
        )


def test_chat_recovery_routes_require_runtime_auth_token(runtime_settings) -> None:
    app = create_runtime_app(runtime_settings, auth_token="runtime-token")

    with TestClient(app) as client:
        assert client.post("/api/chat-recovery/status", json={"workspaces": []}).status_code == 401
        assert client.post("/api/chat-recovery/run", json={"workspaces": []}).status_code == 401
