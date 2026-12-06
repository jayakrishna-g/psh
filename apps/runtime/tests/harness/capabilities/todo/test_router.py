from __future__ import annotations

import asyncio
from typing import Any

import pytest
from fastapi.testclient import TestClient
from local_runtime.harness.capabilities.todo.router import get_chat_todos
from local_runtime.main import create_runtime_app
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.persistence.sql.session import create_engine, create_session_factory
from cairnly_sdk.chat import ChatDomainError


def _create_workspace_chat(client: TestClient, runtime_settings: Any) -> tuple[str, str]:
    workspace_id = client.post(
        "/api/workspaces",
        json={"workspace_root": str(runtime_settings.default_cwd)},
    ).json()["workspace_id"]
    chat_id = client.post(
        f"/api/workspaces/{workspace_id}/chats",
        json={
            "composer_preferences": {
                "mode": "edit",
                "llm_id": "llm-a",
                "extra_tool_server_ids": [],
            },
        },
    ).json()["chat_id"]
    return workspace_id, chat_id


def _create_workspace(client: TestClient, runtime_settings: Any) -> str:
    return client.post(
        "/api/workspaces",
        json={"workspace_root": str(runtime_settings.default_cwd)},
    ).json()["workspace_id"]


async def _set_chat_extra(
    runtime_settings: Any,
    chat_id: str,
    extra: dict[str, object],
) -> None:
    engine = await create_engine(runtime_settings.db_path)
    try:
        sessionmaker = create_session_factory(engine)
        async with sessionmaker() as session:
            chat = await session.get(ChatModel, chat_id)
            assert chat is not None
            chat.extra = extra
            await session.commit()
    finally:
        await engine.dispose()


class _FailingChatRepository:
    async def get_chat(self, chat_id: str) -> Any:
        try:
            raise RuntimeError("database unavailable")
        except RuntimeError as exc:
            raise ChatDomainError(f"Chat {chat_id} unavailable") from exc


def test_chat_todos_route_reads_persisted_snapshot(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id, chat_id = _create_workspace_chat(client, runtime_settings)
        asyncio.run(
            _set_chat_extra(
                runtime_settings,
                chat_id,
                {
                    "todos": [
                        {
                            "id": "todo-1",
                            "content": "Persisted todo",
                            "status": "pending",
                            "active_form": "Persisting todo",
                            "parent_id": None,
                            "depends_on": [],
                        }
                    ]
                },
            )
        )

        response = client.get(f"/api/workspaces/{workspace_id}/chats/{chat_id}/todos")

    assert response.status_code == 200
    assert response.json() == [
        {
            "id": "todo-1",
            "content": "Persisted todo",
            "status": "pending",
            "active_form": "Persisting todo",
            "parent_id": None,
            "depends_on": [],
        }
    ]


def test_chat_todos_route_returns_empty_without_persisted_snapshot(
    runtime_settings: Any,
) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id, chat_id = _create_workspace_chat(client, runtime_settings)

        response = client.get(f"/api/workspaces/{workspace_id}/chats/{chat_id}/todos")

    assert response.status_code == 200
    assert response.json() == []


def test_chat_todos_route_returns_404_for_missing_chat(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)

        response = client.get(f"/api/workspaces/{workspace_id}/chats/missing-chat/todos")

    assert response.status_code == 404
    payload = response.json()
    assert payload["code"] == "not_found"
    assert payload["message"] == "Chat not found"


def test_chat_todos_route_does_not_mask_non_missing_domain_errors() -> None:
    with pytest.raises(ChatDomainError, match="unavailable"):
        asyncio.run(get_chat_todos("workspace-id", _FailingChatRepository(), "chat-id"))


def test_chat_todos_route_reads_explicit_empty_snapshot(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id, chat_id = _create_workspace_chat(client, runtime_settings)
        asyncio.run(_set_chat_extra(runtime_settings, chat_id, {"todos": []}))

        response = client.get(f"/api/workspaces/{workspace_id}/chats/{chat_id}/todos")

    assert response.status_code == 200
    assert response.json() == []


def test_disabling_the_plugin_removes_the_route_and_leaves_chats_working(runtime_settings: Any) -> None:
    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "config.toml").write_text('[plugins]\ndisabled = ["todo"]')

    with TestClient(create_runtime_app(runtime_settings)) as client:
        workspace_id, chat_id = _create_workspace_chat(client, runtime_settings)
        chat = f"/api/workspaces/{workspace_id}/chats/{chat_id}"
        assert client.get(f"{chat}/todos").status_code == 404
        assert client.get(chat).status_code == 200
        status = client.get("/api/plugins").json()

    assert status["disabled"] == ["todo"]
    assert status["problems"] == {}
    assert "todo" not in [plugin["name"] for plugin in status["plugins"]]


def test_the_route_needs_the_token(runtime_settings: Any) -> None:
    with TestClient(create_runtime_app(runtime_settings, auth_token="t")) as client:
        assert client.get("/api/workspaces/w/chats/c/todos").status_code == 401
