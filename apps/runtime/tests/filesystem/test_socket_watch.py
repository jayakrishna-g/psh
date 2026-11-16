"""Real authenticated WebSocket notifications followed by HTTP snapshots."""
from __future__ import annotations

import asyncio
import socket
from types import SimpleNamespace

import httpx
import pytest
import socketio
import uvicorn
from fastapi import Depends, FastAPI
from local_runtime.deps import get_workspace_store, require_auth_token
from local_runtime.filesystem.http_router import router
from local_runtime.main import RuntimeSocketIOServer
from tests.filesystem.test_watch import receive


async def test_authenticated_file_watch_and_reconnect_without_chat_initialization(tmp_path):
    root = tmp_path.resolve() / "project"
    root.mkdir()

    class Store:
        async def get(self, workspace_id):
            if workspace_id != "ws":
                raise KeyError(workspace_id)
            return SimpleNamespace(workspace_root=str(root))

    server = RuntimeSocketIOServer(cors_allowed_origins=[])
    server.expected_auth_token = "filesystem-test"
    # File watching must not initialize a chat, agent, or MCP workspace.
    server.manager = SimpleNamespace(workspace_store=Store())
    api = FastAPI()
    api.state.expected_auth_token = server.expected_auth_token
    api.dependency_overrides[get_workspace_store] = Store
    api.include_router(router, dependencies=[Depends(require_auth_token)])
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    http_server = uvicorn.Server(uvicorn.Config(server.as_asgi(api), log_level="error", lifespan="off"))
    serving = asyncio.create_task(http_server.serve(sockets=[listener]))
    a, b, denied = (socketio.AsyncClient() for _ in range(3))
    events, other_events = asyncio.Queue(), asyncio.Queue()
    a.on("workspace_files_changed", lambda data: events.put_nowait(data))
    b.on("workspace_files_changed", lambda data: other_events.put_nowait(data))
    try:
        async with asyncio.timeout(5):
            while not http_server.started:
                await asyncio.sleep(0.01)
        with pytest.raises(socketio.exceptions.ConnectionError):
            await denied.connect(url, auth={"token": "wrong"}, transports=["websocket"])
        for client in (a, b):
            await client.connect(url, auth={"token": server.expected_auth_token}, transports=["websocket"])
            assert client.transport() == "websocket"
        assert (await a.call("watch_workspace_files", {"workspace_id": "unknown"}))["status"] == "error"
        assert (await a.call("watch_workspace_files", {"workspace_id": "ws"}))["status"] == "ok"
        assert (await receive(events))["resync"]
        (root / "live.cpp").write_text("int main() {}")
        await receive(events, lambda e: "live.cpp" in e["paths"])
        assert other_events.empty(), "authenticated but unsubscribed clients receive no file paths"
        async with httpx.AsyncClient(base_url=url, headers={"Authorization": "Bearer filesystem-test"}) as http:
            listing = await http.get("/api/workspaces/ws/filesystem/children")
            assert listing.status_code == 200
            assert [row["path"] for row in listing.json()["entries"]] == ["live.cpp"]
        await a.disconnect()
        async with asyncio.timeout(5):
            while server.filesystem_watches._watches:
                await asyncio.sleep(0.01)
        (root / "offline.py").write_text("pass")
        await a.connect(url, auth={"token": server.expected_auth_token}, transports=["websocket"])
        await a.call("watch_workspace_files", {"workspace_id": "ws"})
        assert (await receive(events, lambda e: e["resync"]))["paths"] == []
        await a.call("unwatch_workspace_files", {"workspace_id": "ws"})
        assert not server.filesystem_watches._watches
    finally:
        for client in (a, b, denied):
            await client.disconnect()
        await server.close()
        http_server.should_exit = True
        await asyncio.wait_for(serving, timeout=5)
        listener.close()
