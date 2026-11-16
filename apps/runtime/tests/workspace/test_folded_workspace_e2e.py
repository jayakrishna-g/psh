"""Issue #335 end to end: a project's chats survive the startup fold.

Each test runs the real runtime app twice on one database: the first run is
the day's work, the restart runs the startup fold, and the client then asks
for its chats by the workspace ID it held before the restart.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.main import create_runtime_app

DESKTOP_KEY = "local:///project"
OTHER_CLIENT_KEY = "vscode:///project"
CLIENT_CONTEXT = {"host_client": "desktop", "platform": "linux", "shell": "bash"}


@pytest.fixture(autouse=True)
def _offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "isolated-home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: home))

    def offline(_transport, request):
        raise httpx.ConnectError("Real HTTP is disabled in this test", request=request)

    async def offline_async(_transport, request):
        raise httpx.ConnectError("Real HTTP is disabled in this test", request=request)

    async def resolve(self, composer_preferences, **_: object):
        return composer_preferences

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", offline)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", offline_async)
    monkeypatch.setattr(GatewayProxy, "resolve_composer_preferences", resolve)


@pytest.fixture
def project(runtime_settings) -> Path:
    root = runtime_settings.default_cwd / "project"
    root.mkdir()
    return root


def _first_day(runtime_settings, project: Path) -> tuple[str, set[str]]:
    """The desktop registers the project and starts two chats in it."""
    with TestClient(create_runtime_app(runtime_settings)) as client:
        registered = client.post(
            "/api/workspaces",
            json={"workspace_root": str(project), "workspace_key": DESKTOP_KEY},
        )
        assert registered.status_code == 200
        workspace_id = registered.json()["workspace_id"]
        chat_ids = set()
        for _ in range(2):
            created = client.post(
                f"/api/workspaces/{workspace_id}/chats", json={"client_context": CLIENT_CONTEXT}
            )
            assert created.status_code == 200, created.text
            chat_ids.add(created.json()["chat_id"])
        listed = client.get(f"/api/workspaces/{workspace_id}/chats")
        assert {chat["chat_id"] for chat in listed.json()} == chat_ids
    return workspace_id, chat_ids


def _duplicate_registration(runtime_settings, of_workspace: str, *, accessed: str) -> str:
    """A second row for the same folder, as key-decided registration left them."""
    duplicate = "ws_d0d0d0d0d0d0"
    with sqlite3.connect(runtime_settings.db_path) as db:
        root = db.execute(
            "SELECT workspace_root FROM workspace WHERE id = ?", (of_workspace,)
        ).fetchone()[0]
        db.execute(
            "INSERT INTO workspace (id, workspace_root, workspace_key, cwd, client_context,"
            " created_at, updated_at, last_accessed_at) VALUES (?, ?, ?, ?, '{}', ?, ?, ?)",
            (duplicate, root, OTHER_CLIENT_KEY, root, accessed, accessed, accessed),
        )
    return duplicate


def _timestamps(runtime_settings, workspace_id: str) -> tuple[str, str]:
    """When the row was registered, and when its newest chat was active."""
    with sqlite3.connect(runtime_settings.db_path) as db:
        registered = db.execute(
            "SELECT last_accessed_at FROM workspace WHERE id = ?", (workspace_id,)
        ).fetchone()[0]
        last_chat = db.execute(
            "SELECT MAX(updated_at) FROM chat WHERE workspace_id = ?", (workspace_id,)
        ).fetchone()[0]
    return registered, last_chat


def test_chats_stay_with_the_project_after_another_client_registers_it(
    runtime_settings, project: Path
) -> None:
    # The reported sequence: another client registers the folder after the
    # desktop did, the user keeps chatting in the desktop's row, the runtime
    # restarts. The fold used to keep the later registration and move the
    # chats away, leaving the desktop's ID listing nothing.
    desktop_id, chat_ids = _first_day(runtime_settings, project)
    registered, last_chat = _timestamps(runtime_settings, desktop_id)
    between = datetime.fromisoformat(registered) + (
        datetime.fromisoformat(last_chat) - datetime.fromisoformat(registered)
    ) / 2
    assert registered < between.isoformat() < last_chat
    duplicate = _duplicate_registration(runtime_settings, desktop_id, accessed=between.isoformat())

    with TestClient(create_runtime_app(runtime_settings)) as client:  # restart: the fold runs
        listed = client.get(f"/api/workspaces/{desktop_id}/chats")
        folded = client.get(f"/api/workspaces/{duplicate}/chats")

    assert listed.status_code == 200
    assert {chat["chat_id"] for chat in listed.json()} == chat_ids
    assert folded.status_code == 404
    assert folded.json()["details"]["moved_to"] == desktop_id


def test_a_client_holding_the_folded_id_is_told_where_its_chats_went(
    runtime_settings, project: Path
) -> None:
    # Here the other registration really is the newer use, so the desktop's
    # row is folded away; the desktop must learn where its chats went rather
    # than be shown an empty project.
    desktop_id, chat_ids = _first_day(runtime_settings, project)
    later = (datetime.now().astimezone() + timedelta(days=1)).isoformat()
    survivor = _duplicate_registration(runtime_settings, desktop_id, accessed=later)

    with TestClient(create_runtime_app(runtime_settings)) as client:  # restart: the fold runs
        stale = client.get(f"/api/workspaces/{desktop_id}/chats")
        stale_pinned = client.get(f"/api/workspaces/{desktop_id}/chats/pinned")
        stale_workspace = client.get(f"/api/workspaces/{desktop_id}")
        moved = client.get(f"/api/workspaces/{survivor}/chats")

    for response in (stale, stale_pinned, stale_workspace):
        assert response.status_code == 404
        assert response.json()["code"] == "workspace_not_found"
        assert response.json()["details"]["moved_to"] == survivor
    assert moved.status_code == 200
    assert {chat["chat_id"] for chat in moved.json()} == chat_ids
