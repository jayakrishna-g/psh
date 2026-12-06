"""Integration: one GlobalMcpService shared by two Workspaces.

The point of the split: a global server connects ONCE per process, both
workspaces offer its toolset, and a workspace-local alias shadows the global
one for that workspace only.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.mcp.global_pool import GlobalMcpService
from local_runtime.workspace.workspace import Workspace


class FakeServer:
    """Refcounted async-context double mirroring pydantic-ai's MCPServer."""

    def __init__(self, *, tools: list[str] | None = None) -> None:
        self.enters = 0
        self.exits = 0
        self.transport_inits = 0
        self.running_count = 0
        self.tools = tools or []
        self.client = SimpleNamespace(ping=AsyncMock(return_value=True))

    async def list_tools(self) -> list[Any]:
        return [
            SimpleNamespace(
                name=name, description=None, inputSchema={"type": "object"}
            )
            for name in self.tools
        ]

    async def __aenter__(self) -> FakeServer:
        self.enters += 1
        if self.running_count == 0:
            self.transport_inits += 1
        self.running_count += 1
        return self

    async def __aexit__(self, *args: object) -> None:
        self.exits += 1
        self.running_count -= 1

    @property
    def is_running(self) -> bool:
        return self.running_count > 0


def _servers(toolsets: list[Any]) -> list[Any]:
    """The pool-held servers behind an agent build's toolsets (each is wrapped
    to name its tools ``mcp__<server>__<tool>``)."""
    return [toolset.wrapped for toolset in toolsets]


def _fake_auth() -> object:
    auth = MagicMock()
    auth.load_access_token = AsyncMock(return_value=None)
    return auth


def _fake_llm_registry() -> object:
    registry = MagicMock()
    registry.build_model = AsyncMock(return_value=object())
    registry.get_context_window = AsyncMock(return_value=32_000)
    registry.get_input_capabilities = AsyncMock(return_value=(False, False))
    return registry


def _patch_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """Inert per-workspace pools (no subprocess spawns) — the global pool
    stays REAL."""
    from local_runtime.mcp.connections import McpConnections

    monkeypatch.setattr(McpConnections, "connect", AsyncMock())


async def _global_service(tmp_path: Path, server: FakeServer) -> GlobalMcpService:
    service = GlobalMcpService(config_path=tmp_path / "userdata" / "mcp.json")

    def fake_load() -> None:
        service._warnings = []
        service._server_instances = {"gsrv": server}
        service._raw_server_configs = {"gsrv": {"url": "https://g"}}
        service._required_aliases = set()

    service._load_config = fake_load
    await service._initialize()
    return service


def _workspace(
    root: Path, workspace_id: str, service: GlobalMcpService
) -> Workspace:
    (root / ".cairnly").mkdir(parents=True, exist_ok=True)
    return Workspace(
        workspace_id=workspace_id,
        workspace_root=root,
        gateway_url="http://localhost:1234",
        auth=_fake_auth(),
        llm_registry=_fake_llm_registry(),
        global_mcp=service,
    )


@pytest.mark.asyncio
async def test_two_workspaces_share_one_global_connection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = FakeServer(tools=["g_tool"])
    service = await _global_service(tmp_path, server)
    try:
        ws1 = _workspace(tmp_path / "ws1", "ws1", service)
        ws2 = _workspace(tmp_path / "ws2", "ws2", service)
        await ws1.initialize()
        await ws2.initialize()
        try:
            # ONE transport init total — not one per workspace (the pre-split
            # behavior this feature removes).
            assert server.transport_inits == 1
            assert _servers(ws1.mcp_toolsets()) == [server]
            assert _servers(ws2.mcp_toolsets()) == [server]
            assert _servers(ws1.mcp_toolsets())[0] is _servers(ws2.mcp_toolsets())[0]
            for ws in (ws1, ws2):
                assert any(row["name"] == "g_tool" for row in ws.get_tools())
        finally:
            await ws1.close()
            await ws2.close()
        # Workspace teardown must NOT touch the shared pool.
        assert server.running_count == 1
    finally:
        await service.close()
    assert server.running_count == 0


@pytest.mark.asyncio
async def test_workspace_alias_shadows_global_for_that_workspace_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = FakeServer(tools=["g_tool"])
    service = await _global_service(tmp_path, server)  # real pool, connected
    _patch_pool(monkeypatch)  # THEN inert the class for the workspace pools
    try:
        shadowing_root = tmp_path / "ws1"
        (shadowing_root / ".cairnly").mkdir(parents=True)
        (shadowing_root / ".cairnly" / "mcp.json").write_text(
            json.dumps({"mcpServers": {"gsrv": {"command": "local-gsrv", "args": []}}})
        )
        ws1 = _workspace(shadowing_root, "ws1", service)
        ws2 = _workspace(tmp_path / "ws2", "ws2", service)
        await ws1.initialize()
        await ws2.initialize()
        try:
            # ws1 configured its own 'gsrv': the global one is filtered out
            # for ws1 (even though the local one never connected — the pool
            # is stubbed), while ws2 still gets it.
            assert server not in _servers(ws1.mcp_toolsets())
            assert all(row["name"] != "g_tool" for row in ws1.get_tools())
            assert _servers(ws2.mcp_toolsets()) == [server]
            assert any(row["name"] == "g_tool" for row in ws2.get_tools())
        finally:
            await ws1.close()
            await ws2.close()
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_per_chat_disable_omits_server_without_tearing_down(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two chats in one workspace: chat-A disables the global server, chat-B
    keeps it. A's build omits it; B's includes it; the shared connection is
    never torn down (running_count stays 1)."""
    server = FakeServer(tools=["g_tool"])
    service = await _global_service(tmp_path, server)
    try:
        ws = _workspace(tmp_path / "ws", "ws", service)
        await ws.initialize()
        try:
            # chat-A build (disabled) vs chat-B build (enabled) — same shared
            # workspace, different per-chat disabled sets.
            a_toolsets = ws.mcp_toolsets(disabled_aliases={"gsrv"})
            b_toolsets = ws.mcp_toolsets()

            assert a_toolsets == []  # A dropped it
            assert _servers(b_toolsets) == [server]  # B kept it
            assert all(row["name"] != "g_tool" for row in ws.get_tools({"gsrv"}))
            assert any(row["name"] == "g_tool" for row in ws.get_tools())
            # The disable is build-time only — the connection stays live.
            assert server.running_count == 1
        finally:
            await ws.close()
    finally:
        await service.close()
