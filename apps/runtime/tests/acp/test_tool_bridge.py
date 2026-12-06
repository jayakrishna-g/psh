"""Cairnly's artifact tools, called by an MCP client through a chat's grant."""

from __future__ import annotations

import asyncio
import json
import socket
from pathlib import Path
from types import SimpleNamespace

import httpx2
import pytest
import uvicorn
from fastapi import FastAPI
from local_runtime.acp.tool_bridge import TOOL_BRIDGE_PATH, AcpToolBridge
from local_runtime.acp.toolkit import CairnlyToolkit
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.file_paths import FilePathPolicy
from local_runtime.harness.local_files import LocalFiles
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64


@pytest.fixture
async def bridge():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    served = AcpToolBridge(runtime_port=port)
    app = FastAPI()
    app.mount(TOOL_BRIDGE_PATH, served.asgi)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))

    async def serve():
        async with served.running():
            await server.serve()

    task = asyncio.create_task(serve())
    while not server.started:
        await asyncio.sleep(0.01)
    try:
        yield served
    finally:
        server.should_exit = True
        await task


async def call(server, *calls: tuple[str, dict]) -> tuple[list[str], list]:
    headers = {header.name: header.value for header in server.headers}
    async with httpx2.AsyncClient(headers=headers) as http:
        async with streamable_http_client(server.url, http_client=http) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                names = sorted(tool.name for tool in (await session.list_tools()).tools)
                results = [await session.call_tool(name, args) for name, args in calls]
    return names, results


@pytest.mark.asyncio
async def test_an_agent_creates_lists_and_fills_an_artifact_through_the_grant(
    bridge, tmp_path: Path
):
    project = tmp_path / "project"
    project.mkdir()
    (project / "logo.png").write_bytes(PNG)
    (tmp_path / "x.png").write_bytes(PNG)
    store = ArtifactStore(tmp_path / "data")
    artifacts = ArtifactsCapability(
        workspace_id="ws1", chat_id="chat1", artifact_store=store, renderer=None
    )
    server = bridge.grant(
        CairnlyToolkit(
            chat_id="chat1",
            toolsets=[artifacts.get_toolset()],
            deps=SimpleNamespace(
                backend=SimpleNamespace(files=LocalFiles(FilePathPolicy(project)))
            ),
        )
    )
    names, (created,) = await call(
        server,
        ("create_artifact", {"kind": "html", "title": "Q3 report", "content": "<h1>Q3</h1>"}),
    )
    record = json.loads(created.content[0].text)
    path = record["path"]
    _, (listed, asset, outside) = await call(
        server,
        ("list_artifacts", {}),
        ("add_artifact_asset", {"artifact": path, "source": "logo.png"}),
        # A source outside the chat's folder is not read.
        ("add_artifact_asset", {"artifact": path, "source": str(tmp_path / "x.png")}),
    )
    assert {"create_artifact", "list_artifacts", "add_artifact_asset"} <= set(names)
    assert record["status"] == "created" and Path(path).read_text() == "<h1>Q3</h1>"
    assert "Q3 report" in listed.content[0].text
    assert not asset.is_error and "assets/logo.png" in asset.content[0].text
    assert (Path(path).parent / "assets" / "logo.png").read_bytes() == PNG
    assert outside.is_error


@pytest.mark.asyncio
async def test_another_chats_token_is_refused(bridge, tmp_path: Path):
    artifacts = ArtifactsCapability(artifact_store=ArtifactStore(tmp_path / "data"))
    server = bridge.grant(CairnlyToolkit(chat_id="chat1", toolsets=[artifacts.get_toolset()]))
    bridge.revoke(server)
    async with httpx2.AsyncClient() as http:
        response = await http.post(
            server.url,
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            headers={"Authorization": server.headers[0].value, "Accept": "application/json"},
        )
    assert response.status_code == 401


def test_an_external_agent_is_not_told_what_only_native_runs_have(tmp_path):
    from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
    from local_runtime.persistence.artifact.artifact_store import ArtifactStore

    def instructions(external: bool) -> str:
        return ArtifactsCapability(
            workspace_id="ws",
            chat_id="chat",
            artifact_store=ArtifactStore(tmp_path),
            renderer=object(),
            can_see_images=True,
            external_agent=external,
        ).get_instructions()

    native_only = ("web_fetch", "need no\napproval", "is sent back to you", "with `read`")
    assert all(phrase in instructions(False) for phrase in native_only)
    external = instructions(True)
    assert not any(phrase in external for phrase in native_only)
    assert "your own file tools" in external and "call `view_artifact`" in external
