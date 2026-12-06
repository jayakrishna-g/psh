"""Fixtures shared by the ACP and native-agent chat tests."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.chat.sessions import SessionManager
from local_runtime.persistence.sql.engine import open_db
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.settings import RuntimeSettings

AGENT = Path(__file__).parent / "fixtures/sdk_agent.py"


@pytest.fixture
async def world(tmp_path: Path, tmp_session_factory, monkeypatch):
    from local_runtime.chat.runtime_builder import ChatRuntimeBuilder

    async def native_build(*args, **kwargs):
        raise AssertionError("An ACP chat must not build the native Cairnly model/tools")

    monkeypatch.setattr(ChatRuntimeBuilder, "build", native_build)
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    database = await open_db(tmp_path / "test.db")
    settings = RuntimeSettings(
        dev_mode=True,
        auto_title_chats=False,
        default_user_id="user1",
        db_path=tmp_path / "test.db",
        acp_harnesses={
            "qoder": AcpHarnessConfig(name="qoder", command=sys.executable, args=(str(AGENT),)),
            "example": AcpHarnessConfig(name="example", command=sys.executable, args=(str(AGENT),)),
            "prompted": AcpHarnessConfig(
                name="prompted",
                command=sys.executable,
                args=(str(AGENT),),
                system_prompt_arg="--append-system-prompt",
            ),
        },
    )
    manager = SessionManager(settings, database, session_factory=tmp_session_factory)
    workspace = tmp_path / "project"
    workspace.mkdir()
    row = await manager.workspace_store.upsert(str(workspace), cwd=str(workspace))

    async def create(harness="qoder"):
        return await manager.chat_repository.create_chat(
            workspace_id=row.id,
            composer_preferences=ComposerPreferences(harness_id=harness),
            user_id="user1",
        )

    try:
        yield manager, create, row.id
    finally:
        await manager.chat_agents.close_all()
        await database.close()


@pytest.fixture
async def served_bridge(world):
    """The runtime's Cairnly-tools endpoint, served on a real loopback port."""
    import socket

    import uvicorn
    from fastapi import FastAPI
    from local_runtime.acp.tool_bridge import TOOL_BRIDGE_PATH, AcpToolBridge

    manager, create, workspace_id = world
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    bridge = AcpToolBridge(runtime_port=port)
    app = FastAPI()
    app.mount(TOOL_BRIDGE_PATH, bridge.asgi)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))

    async def serve():
        # The bridge's task group must close in the task that opened it.
        async with bridge.running():
            await server.serve()

    serving = asyncio.create_task(serve())
    while not server.started:
        await asyncio.sleep(0.01)
    manager.harnesses.tool_bridge = bridge
    try:
        yield manager, create, workspace_id
    finally:
        await manager.chat_agents.close_all()
        server.should_exit = True
        await serving
