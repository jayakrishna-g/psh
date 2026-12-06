"""Tests for ``Workspace``, ``WorkspaceRegistry``, and the watch loop."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.harness.tools.ask_user import build_ask_user_toolset
from local_runtime.workspace.registry import WorkspaceRegistry
from local_runtime.workspace.watch import WorkspaceWatchLoop
from local_runtime.workspace.workspace import Workspace

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture
def workspace_dir(tmp_path: Path) -> Path:
    cairnly = tmp_path / ".cairnly"
    cairnly.mkdir()
    (cairnly / "Agents.md").write_text("You are a helpful assistant.")
    return tmp_path


@pytest.fixture
def mcp_config_file(workspace_dir: Path) -> Path:
    path = workspace_dir / ".cairnly" / "mcp.json"
    path.write_text(json.dumps({"mcpServers": {}}))
    return path


@pytest.fixture
def fake_auth() -> object:
    """Minimal stand-in for AuthFacade — the workspace only needs the
    handful of methods RuntimeBearerAuth touches."""
    auth = MagicMock()
    auth.load_access_token = AsyncMock(return_value=None)
    auth.store = MagicMock()
    auth.store.clear = AsyncMock()
    return auth


@pytest.fixture
def fake_llm_registry() -> object:
    registry = MagicMock()
    registry.build_model = AsyncMock(return_value=object())
    registry.get_context_window = AsyncMock(return_value=32_000)
    registry.get_input_capabilities = AsyncMock(return_value=(False, False))
    return registry


def _patch_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stub McpConnections so tests don't spawn subprocesses."""
    from local_runtime.mcp.connections import McpConnections

    monkeypatch.setattr(McpConnections, "connect", AsyncMock())
    monkeypatch.setattr(McpConnections, "disconnect", AsyncMock())
    monkeypatch.setattr(McpConnections, "close", AsyncMock())
    monkeypatch.setattr(McpConnections, "connected_aliases", lambda self: set())
    monkeypatch.setattr(McpConnections, "get", lambda self, alias: None)


# ---------------------------------------------------------------------------
# Workspace
# ---------------------------------------------------------------------------

def test_ask_user_toolset_uses_renamed_tool() -> None:
    toolset = build_ask_user_toolset()
    assert "ask_user_question" in toolset.tools
    assert "ask_question" not in toolset.tools


class TestWorkspace:
    async def test_initialize_builds_builtin_toolsets(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _patch_pool(monkeypatch)
        ws = Workspace(
            workspace_id="ws_test",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        await ws.initialize()
        try:
            tool_names = {t["name"] for t in ws.get_tools()}
            assert "ask_user_question" in tool_names
            # Filesystem + shell come from the harness, not from Workspace.
            assert "read_file" not in tool_names
            assert "execute_command" not in tool_names
        finally:
            await ws.close()

    async def test_environment_block_includes_workspace_root(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _patch_pool(monkeypatch)
        runtime_home = workspace_dir / "runtime-home"
        inventory = runtime_home / "toolchain" / "inventory.json"
        inventory.parent.mkdir(parents=True)
        inventory.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "binaries": {
                        "git": {
                            "version": "2.51.0",
                            "installedAt": "2026-08-01T00:00:00Z",
                        },
                        "node": {
                            "version": "22.18.0",
                            "installedAt": "2026-08-01T00:00:00Z",
                        },
                    },
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(runtime_home))
        ws = Workspace(
            workspace_id="ws_test",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        await ws.initialize()
        try:
            from local_runtime.runtime.host_profile import command_shell, host_os
            from local_runtime.schemas.common import ClientContext

            # A repo: the commit it is on changes with every commit, so it is not
            # in the prompt (a changed prompt misses the cache); the agent runs git.
            git = workspace_dir / ".git"
            (git / "refs" / "heads" / "feat").mkdir(parents=True)
            (git / "HEAD").write_text("ref: refs/heads/feat/x\n", encoding="utf-8")
            (git / "refs" / "heads" / "feat" / "x").write_text("a1b2c3d4e5f6\n", encoding="utf-8")

            # The client's own platform and $SHELL describe the desktop, not
            # where commands run (a remote workspace, and `sh -c` regardless).
            block = ws.environment_block(
                ClientContext(host_client="desktop", platform="win32", shell="/bin/zsh"),
                machine_memory=True,
            )
            assert "Git:" not in block
            assert "a1b2c3d" not in block and "feat/x" not in block
            assert str(workspace_dir.resolve()) in block
            assert "win32" not in block and "zsh" not in block
            assert f"- Runtime host (where tools and commands run): {host_os()}" in block
            assert f"- Commands run in: {command_shell()}" in block
            assert 'global memory entry "Machine"' in block
            assert "use without rediscovery" in block
            assert 'git: version "2.51.0"' in block
            assert 'node: version "22.18.0"' in block
            assert "verify only that command" in block
        finally:
            await ws.close()

    async def test_model_access_delegates_to_llm_registry(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _patch_pool(monkeypatch)
        ws = Workspace(
            workspace_id="ws_test",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        try:
            model = await ws.build_model("llm-a")
            context_window = await ws.get_context_window("llm-a")
        finally:
            await ws.close()

        assert model is fake_llm_registry.build_model.return_value
        assert context_window == 32_000
        fake_llm_registry.build_model.assert_awaited_once_with("llm-a")
        fake_llm_registry.get_context_window.assert_awaited_once_with("llm-a")

    async def test_close_shuts_down_pool(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from local_runtime.mcp.connections import McpConnections

        closed = False

        async def fake_close(self):
            nonlocal closed
            closed = True

        monkeypatch.setattr(McpConnections, "connect", AsyncMock())
        monkeypatch.setattr(McpConnections, "disconnect", AsyncMock())
        monkeypatch.setattr(McpConnections, "close", fake_close)
        monkeypatch.setattr(McpConnections, "connected_aliases", lambda self: set())
        monkeypatch.setattr(McpConnections, "get", lambda self, alias: None)

        ws = Workspace(
            workspace_id="ws_test",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        await ws.initialize()
        await ws.close()
        assert closed

    async def test_initialize_indexes_mcp_app_tool_resources(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from local_runtime.mcp.connections import McpConnections

        class FakeServer:
            async def list_tools(self):
                return [
                    SimpleNamespace(
                        name="edit_diagram",
                        description="Edit diagrams",
                        inputSchema={"type": "object", "properties": {}},
                        meta={"ui": {"resourceUri": "ui://drawio/editor"}},
                    )
                ]

        (workspace_dir / ".cairnly" / "mcp.json").write_text(
            json.dumps({"mcpServers": {"drawio": {"command": "drawio-mcp"}}})
        )
        fake_server = FakeServer()
        monkeypatch.setattr(McpConnections, "connect", AsyncMock())
        monkeypatch.setattr(McpConnections, "disconnect", AsyncMock())
        monkeypatch.setattr(McpConnections, "close", AsyncMock())
        monkeypatch.setattr(
            McpConnections,
            "connected_aliases",
            lambda self: {"drawio"},
        )
        monkeypatch.setattr(
            McpConnections,
            "get",
            lambda self, alias: fake_server if alias == "drawio" else None,
        )

        ws = Workspace(
            workspace_id="ws_test",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        await ws.initialize()
        try:
            # Looked up by the name the agent calls the tool.
            assert ws.get_tool_ui_info("edit_diagram") is None
            info = ws.get_tool_ui_info("mcp__drawio__edit_diagram")
            assert info is not None
            assert info.resource_uri == "ui://drawio/editor"
            assert info.server_alias == "drawio"
        finally:
            await ws.close()


# ---------------------------------------------------------------------------
# WorkspaceRegistry
# ---------------------------------------------------------------------------

class TestWorkspaceRegistry:
    async def test_get_or_create_returns_same_instance(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        monkeypatch.setattr(Workspace, "close", AsyncMock())

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            max_size=5,
            ttl_seconds=60,
        )
        try:
            r1 = await registry.get_or_create(
                workspace_id="ws_a",
                workspace_root=workspace_dir,
                gateway_url="http://localhost:1234",
            )
            r2 = await registry.get_or_create(
                workspace_id="ws_a",
                workspace_root=workspace_dir,
                gateway_url="http://localhost:1234",
            )
            assert r1 is r2
            assert registry.size == 1
        finally:
            await registry.close_all()

    async def test_different_workspaces_get_different_instances(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        monkeypatch.setattr(Workspace, "close", AsyncMock())

        ws1 = tmp_path / "project-a"
        ws2 = tmp_path / "project-b"
        ws1.mkdir()
        ws2.mkdir()

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            max_size=5,
            ttl_seconds=60,
        )
        try:
            r1 = await registry.get_or_create(
                workspace_id="ws_a",
                workspace_root=ws1,
                gateway_url="http://localhost:1234",
            )
            r2 = await registry.get_or_create(
                workspace_id="ws_b",
                workspace_root=ws2,
                gateway_url="http://localhost:1234",
            )
            assert r1 is not r2
            assert registry.size == 2
        finally:
            await registry.close_all()

    async def test_lru_eviction(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        close_mock = AsyncMock()
        monkeypatch.setattr(Workspace, "close", close_mock)

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            max_size=2,
            ttl_seconds=600,
        )
        try:
            for i in range(3):
                d = tmp_path / f"proj-{i}"
                d.mkdir()
                await registry.get_or_create(
                    workspace_id=f"ws_{i}",
                    workspace_root=d,
                    gateway_url="http://localhost:1234",
                )
            await asyncio.sleep(0.05)
            assert registry.size == 2
            assert "ws_0" not in registry.active_workspace_ids()
        finally:
            await registry.close_all()

    async def test_ttl_does_not_evict_workspace_with_attached_chat_agent(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from local_runtime.workspace import registry as registry_module

        clock = [100.0]
        monkeypatch.setattr(registry_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        class _Agent:
            pass

        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        close_mock = AsyncMock()
        monkeypatch.setattr(Workspace, "close", close_mock)

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            max_size=5,
            ttl_seconds=0,
        )
        try:
            workspace = await registry.get_or_create(
                workspace_id="ws_active",
                workspace_root=workspace_dir,
                gateway_url="http://localhost:1234",
            )
            agent = _Agent()
            workspace.attach_chat_agent("chat-active", agent)

            clock[0] += 1
            await registry._evict_stale()

            assert registry.size == 1
            assert close_mock.await_count == 0

            workspace.detach_chat_agent("chat-active")
            clock[0] += 1
            await registry._evict_stale()

            assert registry.size == 0
            assert close_mock.await_count == 1
        finally:
            await registry.close_all()

    async def test_dispose_removes_workspace(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        monkeypatch.setattr(Workspace, "close", AsyncMock())

        registry = WorkspaceRegistry(auth=fake_auth, llm_registry=fake_llm_registry)
        await registry.get_or_create(
            workspace_id="ws_x",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
        )
        assert registry.size == 1
        assert await registry.dispose("ws_x") is True
        assert registry.size == 0
        assert await registry.dispose("ws_x") is False


# ---------------------------------------------------------------------------
# Watch Loop (watchfiles-backed)
# ---------------------------------------------------------------------------

class TestWorkspaceWatchLoop:
    async def test_detects_config_change(self, workspace_dir: Path) -> None:
        changes: list[None] = []
        fired = asyncio.Event()

        async def on_change(kinds) -> None:
            changes.append(None)
            fired.set()

        loop = WorkspaceWatchLoop(
            workspace_root=workspace_dir,
            on_change=on_change,
            debounce_ms=100,
        )
        loop.start()
        assert loop.is_running
        try:
            await asyncio.wait_for(fired.wait(), 5)
            changes.clear()
            (workspace_dir / ".cairnly" / "mcp.json").write_text(
                '{"mcpServers": {"test": {}}}'
            )
            await asyncio.sleep(1.0)
            assert len(changes) >= 1
        finally:
            await loop.stop()
            assert not loop.is_running

    async def test_detects_workspace_skill_directory_change(
        self,
        workspace_dir: Path,
        tmp_path: Path,
    ) -> None:
        fired = asyncio.Event()
        calls = 0

        async def on_change(kinds) -> None:
            nonlocal calls
            calls += 1
            fired.set()

        user_data_dir = tmp_path / "user-data"
        user_data_dir.mkdir()
        loop = WorkspaceWatchLoop(
            workspace_root=workspace_dir,
            user_data_dir=user_data_dir,
            on_change=on_change,
            debounce_ms=100,
        )
        loop.start()
        assert loop.is_running
        try:
            await asyncio.wait_for(fired.wait(), 5)
            fired.clear()
            calls = 0
            skill_dir = workspace_dir / ".cairnly" / "skills" / "demo"
            skill_dir.mkdir(parents=True)
            (skill_dir / "SKILL.md").write_text("# Demo skill\n")

            await asyncio.wait_for(fired.wait(), timeout=5.0)
            assert calls >= 1
        finally:
            await loop.stop()
            assert not loop.is_running

    async def test_stop_cancels_loop(self, workspace_dir: Path) -> None:
        loop = WorkspaceWatchLoop(
            workspace_root=workspace_dir,
            on_change=AsyncMock(),
        )
        loop.start()
        assert loop.is_running
        await loop.stop()
        assert not loop.is_running


# ---------------------------------------------------------------------------
# Refresh gating (change-attributed refresh)
# ---------------------------------------------------------------------------

class TestRefreshGating:
    async def test_mcp_sources_merge_and_refresh(self, workspace_dir, fake_auth, fake_llm_registry):
        from local_runtime.workspace.watch import ConfigChangeKind

        def write(name, key, entries):
            path = workspace_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({key: entries}))

        base = {"command": "base", "args": [], "required": True}
        preferred = {"command": "preferred", "args": []}
        write("mcp.json", "mcpServers", {"shared": base, "legacy": base})
        write(".mcp.json", "servers", {"shared": preferred, "portable": preferred})
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        ws._load_user_servers()
        assert set(ws._raw_server_configs) == {"shared", "legacy", "portable"}
        assert ws._raw_server_configs["shared"] == preferred
        assert ws._required_aliases() == {"legacy"}

        write(".cairnly/mcp.json", "mcpServers", {"shared": {"command": "cairnly", "args": []}})
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp}))
        assert ws._raw_server_configs["shared"] == {"command": "cairnly", "args": []}
        (workspace_dir / ".cairnly/mcp.json").unlink()
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp}))
        assert ws._raw_server_configs["shared"] == preferred

    def test_custom_mcp_path_merges_with_defaults(self, workspace_dir, fake_auth, fake_llm_registry):
        (workspace_dir / ".mcp.json").write_text(json.dumps({"mcpServers": {
            "shared": {"command": "default", "args": []}, "portable": {"command": "portable", "args": []}
        }}))
        (workspace_dir / "tools.json").write_text(json.dumps({"servers": {
            "shared": {"command": "custom", "args": []}
        }}))
        ws = Workspace(workspace_id="custom", workspace_root=workspace_dir,
                       gateway_url="http://localhost:1234", auth=fake_auth,
                       llm_registry=fake_llm_registry, mcp_config_path=Path("tools.json"))
        ws._load_user_servers()
        assert set(ws._raw_server_configs) == {"shared", "portable"}
        assert ws._raw_server_configs["shared"] == {"command": "custom", "args": []}

    async def test_root_agents_instructions_load_and_refresh(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        from local_runtime.workspace.watch import ConfigChangeKind

        root_instructions = workspace_dir / "AGENTS.md"
        root_instructions.write_text("Follow repository conventions.")
        (workspace_dir / "CLAUDE.md").write_text("Use the project test runner.")
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)
        section = ws.context_file_section()
        assert "Follow repository conventions." in section
        assert "You are a helpful assistant." in section
        assert "Use the project test runner." in section

        root_instructions.write_text("Run focused tests.")
        assert await ws.refresh(frozenset({ConfigChangeKind.context})) is True
        assert "Run focused tests." in ws.context_file_section()
        assert "Follow repository conventions." not in ws.context_file_section()
        # Agents compare this section at turn start; no blanket rebuild.
        agent.invalidate.assert_not_called()

        root_instructions.unlink()
        assert await ws.refresh(frozenset({ConfigChangeKind.context})) is True
        assert "Run focused tests." not in ws.context_file_section()
        assert "You are a helpful assistant." in ws.context_file_section()

    def _workspace(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> Workspace:
        ws = Workspace(
            workspace_id="ws_refresh",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        # Stub the MCP surface — these tests exercise gating, not transport.
        ws._mcp_lifecycle = SimpleNamespace(
            disconnect_servers=AsyncMock(),
            connect_new_servers=AsyncMock(return_value={}),
            discover_all_tools=AsyncMock(return_value=({}, {}, [])),
        )
        ws._pool = MagicMock(connected_aliases=MagicMock(return_value=set()))
        ws._rebuild_tool_cache = MagicMock()
        ws.capabilities = MagicMock()
        ws._reload_context_files()  # seed baseline content
        return ws

    def _attach_agent(self, ws: Workspace) -> MagicMock:
        agent = MagicMock()
        ws.attach_chat_agent("chat1", agent)
        return agent

    async def test_skills_only_change_skips_mcp_but_invalidates(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)
        ws._refresh_mcp_servers = AsyncMock()

        changed = await ws.refresh(frozenset({ConfigChangeKind.skills}))

        assert changed is True
        agent.invalidate.assert_called_once()  # agents embed the skills toolset
        ws._refresh_mcp_servers.assert_not_awaited()  # live sessions untouched
        ws.capabilities.prepare.assert_called_once_with(refresh=True)
        ws.capabilities.publish.assert_called_once_with(ws.capabilities.prepare.return_value)

    async def test_subagents_change_only_invalidates_agents(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)
        ws._refresh_mcp_servers = AsyncMock()
        assert await ws.refresh(frozenset({ConfigChangeKind.subagents})) is True
        agent.invalidate.assert_called_once()
        ws._refresh_mcp_servers.assert_not_awaited()
        ws.capabilities.prepare.assert_not_called()

    async def test_mcp_noop_change_does_not_invalidate(
        self,
        workspace_dir: Path,
        mcp_config_file: Path,
        fake_auth: object,
        fake_llm_registry: object,
    ) -> None:
        """An mcp.json event whose merged diff is empty for this workspace
        (e.g. a whitespace edit, or a global-config change that doesn't affect
        it) must not invalidate attached agents — invalidation waves during a
        long WAITING_FOR_APPROVAL park force a rebuild on resume."""
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)

        changed = await ws.refresh(frozenset({ConfigChangeKind.mcp}))

        assert changed is False
        agent.invalidate.assert_not_called()

    async def test_context_change_is_reported_only_when_content_differs(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)

        # Spurious event, same content -> no invalidation.
        assert await ws.refresh(frozenset({ConfigChangeKind.context})) is False
        agent.invalidate.assert_not_called()

        # Real content change: reported, and the new section is what agents
        # compare at turn start (BuildInputs.agents_md) — no blanket rebuild.
        (workspace_dir / ".cairnly" / "Agents.md").write_text("New instructions.")
        assert await ws.refresh(frozenset({ConfigChangeKind.context})) is True
        assert "New instructions." in ws.context_file_section()
        agent.invalidate.assert_not_called()

    async def test_changed_server_config_reconnects_same_alias(
        self,
        workspace_dir: Path,
        mcp_config_file: Path,
        fake_auth: object,
        fake_llm_registry: object,
    ) -> None:
        """A same-alias config edit (command/args/env) must reconnect the
        server — previously the old session stayed bound to the old config."""
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)

        mcp_config_file.write_text(
            json.dumps({"mcpServers": {"srv": {"command": "echo", "args": ["one"]}}})
        )
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp})) is True
        assert set(ws._server_instances) == {"srv"}
        # MCP-only: agents re-check their servers at turn start and rebuild
        # exactly when theirs changed — no blanket invalidation.
        agent.invalidate.assert_not_called()
        first = ws._server_instances["srv"]

        # Same alias, different args -> disconnect + a FRESH server object,
        # which is what makes the turn-start identity check rebuild.
        mcp_config_file.write_text(
            json.dumps({"mcpServers": {"srv": {"command": "echo", "args": ["two"]}}})
        )
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp})) is True
        disconnected = ws._mcp_lifecycle.disconnect_servers.await_args_list[-1].args[0]
        assert "srv" in disconnected
        assert ws._server_instances["srv"] is not first
        agent.invalidate.assert_not_called()

    async def test_headers_only_edit_is_detected_as_changed(
        self,
        workspace_dir: Path,
        mcp_config_file: Path,
        fake_auth: object,
        fake_llm_registry: object,
    ) -> None:
        """Raw-config comparison must catch header-only edits (token rotation):
        pydantic-ai's HTTP server classes compare only id/tool_prefix/url, so
        instance equality would silently keep the stale Authorization header."""
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)

        mcp_config_file.write_text(
            json.dumps({"mcpServers": {"api": {
                "url": "http://x/mcp", "headers": {"Authorization": "Bearer OLD"},
            }}})
        )
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp})) is True

        mcp_config_file.write_text(
            json.dumps({"mcpServers": {"api": {
                "url": "http://x/mcp", "headers": {"Authorization": "Bearer NEW"},
            }}})
        )
        assert await ws.refresh(frozenset({ConfigChangeKind.mcp})) is True
        disconnected = ws._mcp_lifecycle.disconnect_servers.await_args_list[-1].args[0]
        assert "api" in disconnected

    async def test_noop_watch_change_does_not_fire_watch_callback(
        self,
        workspace_dir: Path,
        mcp_config_file: Path,
        fake_auth: object,
        fake_llm_registry: object,
    ) -> None:
        """The watch callback fans out to the workspace_config_changed saga,
        which invalidates every live agent — a no-op edit must not fire it, or
        refresh()'s gating is defeated on the primary file-watch path."""
        from local_runtime.workspace.watch import ConfigChangeKind

        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        ws._watch_callback = AsyncMock()

        # No-op mcp event -> no fan-out.
        await ws._on_watch_change(frozenset({ConfigChangeKind.mcp}))
        ws._watch_callback.assert_not_awaited()

        # Real change -> fan-out fires.
        (workspace_dir / ".cairnly" / "Agents.md").write_text("Changed instructions.")
        await ws._on_watch_change(frozenset({ConfigChangeKind.context}))
        ws._watch_callback.assert_awaited_once_with("ws_refresh")

    async def test_manual_full_refresh_always_invalidates_but_reports_honestly(
        self,
        workspace_dir: Path,
        mcp_config_file: Path,
        fake_auth: object,
        fake_llm_registry: object,
    ) -> None:
        """kinds=None (manual/API callers) keeps the old contract: invalidate
        unconditionally; but the telemetry return reports only concrete,
        detected changes."""
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry)
        agent = self._attach_agent(ws)

        changed = await ws.refresh()  # nothing on disk changed

        assert changed is False  # no concrete change detected
        agent.invalidate.assert_called_once()  # but manual refresh still kicks agents


# ---------------------------------------------------------------------------
# Periodic stale sweep + LRU attached-guard
# ---------------------------------------------------------------------------

class TestRegistrySweeps:
    async def test_periodic_sweep_evicts_stale_workspace_without_new_creations(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """The one-shot per-creation TTL check is gone: the periodic sweep must
        evict an idle workspace even when nothing new is ever created."""
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        closed = AsyncMock()
        monkeypatch.setattr(Workspace, "close", closed)

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            ttl_seconds=0.05,
            stale_sweep_interval_seconds=0.05,
        )
        ws_root = tmp_path / "p"
        ws_root.mkdir()
        await registry.get_or_create(
            workspace_id="ws_stale",
            workspace_root=ws_root,
            gateway_url="http://localhost:1234",
        )
        registry.start_stale_sweep()
        try:
            for _ in range(100):
                if registry.size == 0:
                    break
                await asyncio.sleep(0.02)
        finally:
            await registry.stop_stale_sweep()

        assert registry.size == 0
        closed.assert_awaited()

    async def test_lru_overflow_never_evicts_attached_workspaces(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """A chat parked at WAITING_FOR_APPROVAL keeps its workspace LRU-oldest;
        overflow eviction must skip it and take the next unattached entry."""
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())
        monkeypatch.setattr(Workspace, "close", AsyncMock())

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            max_size=2,
            ttl_seconds=3600,
        )
        roots = []
        for name in ("a", "b", "c"):
            root = tmp_path / name
            root.mkdir()
            roots.append(root)

        ws_a = await registry.get_or_create(
            workspace_id="ws_a", workspace_root=roots[0], gateway_url="http://x"
        )
        # ws_a is oldest but has a parked chat attached. Keep a strong local
        # reference — attachments are weakrefs (in production the ChatAgent
        # registry holds the agent alive).
        parked_agent = MagicMock()
        ws_a.attach_chat_agent("chat1", parked_agent)
        await registry.get_or_create(
            workspace_id="ws_b", workspace_root=roots[1], gateway_url="http://x"
        )
        await registry.get_or_create(
            workspace_id="ws_c", workspace_root=roots[2], gateway_url="http://x"
        )
        # Give the fire-and-forget close task a beat to run.
        await asyncio.sleep(0.05)

        ids = set(registry.active_workspace_ids())
        assert "ws_a" in ids, "attached (parked) workspace must survive LRU overflow"
        assert len(ids) == 2  # the unattached middle entry was evicted instead
        del parked_agent  # strong ref held through the assertions above


class TestStaleSweepRaces:
    async def test_workspace_revived_mid_sweep_is_not_evicted(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """CR-002: selection and pop happen under separate lock holds; a get()
        landing in that window revives the workspace, and the sweep must
        re-validate before popping — otherwise it closes the MCP pool
        underneath the caller it was just handed to."""
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())

        close_started = asyncio.Event()
        release_close = asyncio.Event()
        closed_ids: list[str] = []

        async def slow_close(self: Workspace) -> None:
            close_started.set()
            await release_close.wait()
            closed_ids.append(self.workspace_id)

        monkeypatch.setattr(Workspace, "close", slow_close)

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            ttl_seconds=0.01,
        )
        for name in ("ws_a", "ws_b"):
            root = tmp_path / name
            root.mkdir()
            await registry.get_or_create(
                workspace_id=name, workspace_root=root, gateway_url="http://x"
            )
        await asyncio.sleep(0.05)  # both entries go stale

        sweep = asyncio.create_task(registry._evict_stale())
        await asyncio.wait_for(close_started.wait(), timeout=2.0)  # ws_a mid-close

        # The revival: a caller gets ws_b while the sweep is between its
        # selection and its pop.
        revived = await registry.get("ws_b")
        assert revived is not None

        release_close.set()
        await asyncio.wait_for(sweep, timeout=2.0)

        assert closed_ids == ["ws_a"], "revived ws_b must not be closed"
        assert "ws_b" in registry.active_workspace_ids()

    async def test_stop_stale_sweep_waits_for_in_flight_close(
        self,
        tmp_path: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """CR-003: cancelling the sweep mid-close must not detach the close —
        stop_stale_sweep() may only return once the in-flight close finished,
        or shutdown proceeds while MCP/watch teardown is still pending."""
        monkeypatch.setattr(Workspace, "initialize", AsyncMock())

        close_started = asyncio.Event()
        release_close = asyncio.Event()
        closed_ids: list[str] = []

        async def slow_close(self: Workspace) -> None:
            close_started.set()
            await release_close.wait()
            closed_ids.append(self.workspace_id)

        monkeypatch.setattr(Workspace, "close", slow_close)

        registry = WorkspaceRegistry(
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            ttl_seconds=0.01,
            stale_sweep_interval_seconds=0.01,
        )
        root = tmp_path / "p"
        root.mkdir()
        await registry.get_or_create(
            workspace_id="ws_x", workspace_root=root, gateway_url="http://x"
        )
        await asyncio.sleep(0.05)  # entry goes stale
        registry.start_stale_sweep()
        await asyncio.wait_for(close_started.wait(), timeout=2.0)  # tick mid-close

        stop_task = asyncio.create_task(registry.stop_stale_sweep())
        await asyncio.sleep(0.05)
        assert not stop_task.done(), "stop must block on the in-flight close"
        assert closed_ids == []

        release_close.set()
        await asyncio.wait_for(stop_task, timeout=2.0)
        assert closed_ids == ["ws_x"], "the in-flight close must complete before stop returns"


# ---------------------------------------------------------------------------
# MCP health sweep wiring
# ---------------------------------------------------------------------------

class TestMcpHealth:
    async def test_heal_mcp_rediscovers_tools_on_revival(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        ws = Workspace(
            workspace_id="ws_heal",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value={"srv"}),
            check_health=AsyncMock(return_value={"srv": True}),
        )
        ws._mcp_lifecycle = SimpleNamespace(
            discover_all_tools=AsyncMock(return_value=({}, {}, [])),
        )
        ws._rebuild_tool_cache = MagicMock()

        results = await ws.heal_mcp(force=True)

        assert results == {"srv": True}
        ws._pool.check_health.assert_awaited_once()
        assert ws._pool.check_health.await_args.kwargs["force"] is True
        # srv was dead and came back -> tools rediscovered.
        ws._mcp_lifecycle.discover_all_tools.assert_awaited_once()
        ws._rebuild_tool_cache.assert_called_once()

    async def test_heal_mcp_skips_rediscovery_when_nothing_revived(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        ws = Workspace(
            workspace_id="ws_heal2",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value=set()),
            check_health=AsyncMock(return_value={"srv": True}),
        )
        ws._mcp_lifecycle = SimpleNamespace(
            discover_all_tools=AsyncMock(),
        )

        await ws.heal_mcp()

        ws._mcp_lifecycle.discover_all_tools.assert_not_awaited()

    async def test_heal_mcp_retries_rediscovery_after_interruption(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """A heal can die between the pool committing a reconnect and the tool
        rediscovery (turn cancel, discovery error). By the next sweep the alias
        is already 'connected', so a per-call dead-before diff would never
        repair the cache — the revival must be retained until discovery runs."""
        ws = Workspace(
            workspace_id="ws_retry",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value={"srv"}),
            check_health=AsyncMock(return_value={"srv": True}),
        )
        ws._mcp_lifecycle = SimpleNamespace(
            discover_all_tools=AsyncMock(side_effect=RuntimeError("interrupted")),
        )

        with pytest.raises(RuntimeError):
            await ws.heal_mcp(force=True)
        assert ws._pending_rediscovery == {"srv"}

        # Next sweep: nothing newly revived, but the retained alias repairs.
        ws._pool.dead_aliases.return_value = set()
        ws._pool.check_health.return_value = {}
        ws._mcp_lifecycle.discover_all_tools = AsyncMock(return_value=({}, {}, []))
        ws._rebuild_tool_cache = MagicMock()

        await ws.heal_mcp()

        ws._mcp_lifecycle.discover_all_tools.assert_awaited_once()
        ws._rebuild_tool_cache.assert_called_once()
        assert ws._pending_rediscovery == set()

    async def test_initialize_starts_and_close_stops_health_sweep(
        self,
        workspace_dir: Path,
        fake_auth: object,
        fake_llm_registry: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _patch_pool(monkeypatch)
        ws = Workspace(
            workspace_id="ws_health_task",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        await ws.initialize()
        try:
            assert ws._mcp_health.is_running
        finally:
            await ws.close()
        assert not ws._mcp_health.is_running

    async def test_pool_state_changes_forward_to_connection_signals(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """Pool liveness transitions ride the existing McpConnection signal
        vocabulary so trackers/UI see reconnects like any other connect."""
        ws = Workspace(
            workspace_id="ws_signals",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        notify = AsyncMock()
        ws._mcp_lifecycle = SimpleNamespace(notify_connection=notify)

        await ws._on_pool_state_change("srv", "lost", "boom")
        await ws._on_pool_state_change("srv", "reconnecting", None)
        await ws._on_pool_state_change("srv", "reconnected", None)
        await ws._on_pool_state_change("srv", "reconnect_failed", "still down")

        signals = [call.args[1] for call in notify.await_args_list]
        assert signals == [
            "disconnect_requested",
            "connect_requested",
            "handshake_ok",
            "handshake_error",
        ]

    async def test_pool_and_periodic_task_wiring_is_pinned(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """Pin the constructor wiring itself: the pool must be built with the
        workspace's state-change callback and the health sweep must tick
        heal_mcp — deleting either wiring keeps every behavior test green."""
        ws = Workspace(
            workspace_id="ws_wiring",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        callback = ws._pool._on_state_change
        assert getattr(callback, "__func__", None) is Workspace._on_pool_state_change
        tick = ws._mcp_health._tick
        assert getattr(tick, "__func__", None) is Workspace.heal_mcp

    async def test_unforced_heal_skips_while_a_turn_is_streaming(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """The periodic sweep must not ping-probe (and possibly tear down)
        servers while a turn is actively running tools; the pre-resume
        force heal still goes through."""
        ws = Workspace(
            workspace_id="ws_quiet",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value=set()),
            check_health=AsyncMock(return_value={}),
        )
        streaming_agent = MagicMock(state=ChatLifecycleState.STREAMING)
        ws.attach_chat_agent("chat1", streaming_agent)

        assert await ws.heal_mcp() == {}
        ws._pool.check_health.assert_not_awaited()

        await ws.heal_mcp(force=True)
        ws._pool.check_health.assert_awaited_once()

        streaming_agent.state = ChatLifecycleState.IDLE
        await ws.heal_mcp()
        assert ws._pool.check_health.await_count == 2

    async def test_heal_mcp_serialises_with_refresh_lock(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """heal_mcp and refresh() both mutate pool connections and the tool
        cache; an unserialised heal could resurrect a server a concurrent
        refresh just removed."""
        ws = Workspace(
            workspace_id="ws_serial",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value=set()),
            check_health=AsyncMock(return_value={}),
        )

        await ws._refresh_lock.acquire()
        heal = asyncio.create_task(ws.heal_mcp(force=True))
        for _ in range(4):
            await asyncio.sleep(0)
        ws._pool.check_health.assert_not_awaited()  # blocked behind refresh

        ws._refresh_lock.release()
        await asyncio.wait_for(heal, timeout=2.0)
        ws._pool.check_health.assert_awaited_once()

    async def test_a_server_whose_first_connect_failed_is_retried(
        self, workspace_dir: Path, fake_auth: object, fake_llm_registry: object
    ) -> None:
        """The old pool forgot a server whose first connect failed: only a
        config edit (or the workspace being rebuilt) ever tried it again, and
        its "was skipped" warning stayed after it recovered."""

        class FlakyServer:
            def __init__(self) -> None:
                self.fail_enters = 1
                self.running_count = 0
                self.client = SimpleNamespace(ping=AsyncMock(return_value=True))

            async def __aenter__(self) -> FlakyServer:
                if self.fail_enters:
                    self.fail_enters -= 1
                    raise RuntimeError("npx cold start")
                self.running_count += 1
                return self

            async def __aexit__(self, *args: object) -> None:
                self.running_count -= 1

            @property
            def is_running(self) -> bool:
                return self.running_count > 0

            async def list_tools(self) -> list[Any]:
                return [SimpleNamespace(name="late_tool", description=None, inputSchema={})]

        flaky = FlakyServer()
        ws = Workspace(
            workspace_id="ws_retry",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
        )

        def load_servers() -> None:
            ws._server_instances["flaky"] = flaky
            ws._raw_server_configs["flaky"] = {"command": "npx"}

        ws._load_user_servers = load_servers
        await ws.initialize()
        try:
            assert ws.connected_aliases() == set()
            assert any("'flaky' was skipped: npx cold start" in w for w in ws.warnings)

            results = await ws.heal_mcp(force=True)

            assert results["flaky"] is True
            assert ws.connected_aliases() == {"flaky"}
            assert "late_tool" in {row["name"] for row in ws.get_tools()}
            assert not any("flaky" in w for w in ws.warnings)
        finally:
            await ws.close()
        assert flaky.running_count == 0


# ---------------------------------------------------------------------------
# Global-pool facade
# ---------------------------------------------------------------------------

def _fake_global(
    *,
    configured: set[str] = frozenset(),
    toolsets: dict[str, object] | None = None,
    tools: list[dict] | None = None,
    ui: dict[str, object] | None = None,
    warnings: list[str] | None = None,
):
    """Stub GlobalMcpService read API."""
    from local_runtime.workspace.models import LocalToolBinding

    toolsets = toolsets or {}
    tools = tools or []
    bindings = {
        row["name"]: LocalToolBinding(
            alias=row["alias"], name=row["name"], description=None, parameters={}
        )
        for row in tools
    }

    def get_toolsets(*, exclude=frozenset()):
        return [t for a, t in sorted(toolsets.items()) if a not in exclude]

    def tool_entries(*, exclude=frozenset()):
        return [row for row in tools if row["alias"] not in exclude]

    return SimpleNamespace(
        configured_aliases=lambda: set(configured),
        connected_aliases=lambda: set(toolsets),
        get_toolsets=get_toolsets,
        tool_entries=tool_entries,
        tool_bindings=lambda: dict(bindings),
        get_tool_ui_info=lambda name: (ui or {}).get(name),
        warnings=list(warnings or []),
        heal=AsyncMock(return_value={}),
    )


class TestGlobalFacade:
    def _workspace(
        self, workspace_dir: Path, fake_auth, fake_llm_registry, global_mcp=None
    ) -> Workspace:
        return Workspace(
            workspace_id="ws_facade",
            workspace_root=workspace_dir,
            gateway_url="http://localhost:1234",
            auth=fake_auth,
            llm_registry=fake_llm_registry,
            global_mcp=global_mcp,
        )

    async def test_unions_global_toolsets_and_tools(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        global_server = object()
        gm = _fake_global(
            configured={"gsrv"},
            toolsets={"gsrv": global_server},
            tools=[{"alias": "gsrv", "name": "g_tool", "description": None}],
            warnings=["global warning"],
        )
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)

        assert ws.mcp_toolsets() == [global_server]
        assert any(row["name"] == "g_tool" for row in ws.get_tools())
        assert ws.tool_count() == 1
        assert "global warning" in ws.warnings

    async def test_workspace_config_shadows_global_alias(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        """An alias configured in BOTH scopes: the workspace one wins, even
        while its own connection is down (configured, not live)."""
        global_server = object()
        gm = _fake_global(
            configured={"shared", "only_global"},
            toolsets={"shared": global_server, "only_global": object()},
            tools=[
                {"alias": "shared", "name": "shared_tool", "description": None},
                {"alias": "only_global", "name": "og_tool", "description": None},
            ],
        )
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)
        ws._raw_server_configs = {"shared": {"command": "x"}}  # configured locally

        toolsets = ws.mcp_toolsets()
        assert global_server not in toolsets  # shadowed even though ws pool is empty
        tool_names = {row["name"] for row in ws.get_tools()}
        assert "og_tool" in tool_names
        assert "shared_tool" not in tool_names
        assert ws.tool_count() == 1

    async def test_same_tool_name_on_two_servers_lists_both(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        """Each server's tools reach the agent as ``mcp__<server>__<tool>``, so
        a workspace and a global server sharing a tool name are both listed
        and counted, and neither borrows the other's MCP App UI."""
        from local_runtime.workspace.models import LocalToolBinding, McpAppToolInfo

        global_ui = McpAppToolInfo(resource_uri="ui://g", server_alias="gsrv")
        gm = _fake_global(
            configured={"gsrv"},
            tools=[{"alias": "gsrv", "name": "dup_tool", "description": "global"}],
            ui={"mcp__gsrv__dup_tool": global_ui},
        )
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)
        ws._tools_by_name = {
            "mcp__wsrv__dup_tool": LocalToolBinding(
                alias="wsrv", name="dup_tool", description="local", parameters={}
            )
        }
        ws._rebuild_tool_cache()

        rows = [row for row in ws.get_tools() if row["name"] == "dup_tool"]
        assert sorted(row["alias"] for row in rows) == ["gsrv", "wsrv"]
        assert ws.tool_count() == 2
        assert ws.get_tool_ui_info("mcp__wsrv__dup_tool") is None
        assert ws.get_tool_ui_info("mcp__gsrv__dup_tool") is global_ui

    async def test_global_ui_info_fallback_respects_shadowing(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        from local_runtime.workspace.models import McpAppToolInfo

        info = McpAppToolInfo(resource_uri="ui://g", server_alias="gsrv")
        gm = _fake_global(configured={"gsrv"}, ui={"g_tool": info})
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)

        assert ws.get_tool_ui_info("g_tool") is info
        ws._raw_server_configs = {"gsrv": {"command": "x"}}  # now shadowed
        assert ws.get_tool_ui_info("g_tool") is None

    async def test_none_global_degrades_cleanly(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, None)
        assert ws.mcp_toolsets() == []
        assert ws.get_tools() == []
        assert ws.tool_count() == 0
        assert ws.warnings == []
        assert ws.get_tool_ui_info("anything") is None

    async def test_force_heal_propagates_to_global_pool(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        gm = _fake_global()
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)
        ws._pool = MagicMock(
            dead_aliases=MagicMock(return_value=set()),
            check_health=AsyncMock(return_value={}),
        )

        await ws.heal_mcp()  # unforced: the global service runs its own sweep
        gm.heal.assert_not_awaited()

        await ws.heal_mcp(force=True)  # pre-resume: must revive global too
        gm.heal.assert_awaited_once_with(force=True)

    async def test_per_chat_disable_drops_global_server(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        """A per-chat disabled alias removes the server from THIS chat's
        toolset + listing, but the global service stays untouched (the shared
        connection is not torn down)."""
        gsrv = object()
        gm = _fake_global(
            configured={"gsrv"},
            toolsets={"gsrv": gsrv},
            tools=[{"alias": "gsrv", "name": "g_tool", "description": None}],
        )
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)
        ws._rebuild_tool_cache()  # seed the builtin row into the cache

        assert ws.mcp_toolsets() == [gsrv]  # enabled by default
        assert ws.mcp_toolsets(disabled_aliases={"gsrv"}) == []
        assert all(
            row["name"] != "g_tool" for row in ws.get_tools({"gsrv"})
        )
        assert ws.tool_count({"gsrv"}) == 0
        # Builtins survive the disable.
        assert any(
            row["alias"] == "builtin" for row in ws.get_tools({"gsrv"})
        )

    async def test_per_chat_disable_drops_workspace_pool_server(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        from local_runtime.workspace.models import LocalToolBinding

        wsrv = object()
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, None)
        ws._pool = MagicMock(
            connected_aliases=MagicMock(return_value={"wsrv"}),
            get=MagicMock(side_effect=lambda alias: wsrv if alias == "wsrv" else None),
        )
        ws._tools_by_name = {
            "w_tool": LocalToolBinding(
                alias="wsrv", name="w_tool", description=None, parameters={}
            )
        }
        ws._rebuild_tool_cache()

        assert [t.wrapped for t in ws.mcp_toolsets()] == [wsrv]
        assert ws.mcp_toolsets(disabled_aliases={"wsrv"}) == []
        assert all(row["name"] != "w_tool" for row in ws.get_tools({"wsrv"}))
        assert ws.tool_count({"wsrv"}) == 0

    async def test_disable_set_mixes_runtime_default_id_and_config_alias(
        self, workspace_dir: Path, fake_auth, fake_llm_registry
    ) -> None:
        """The flat disabled set carries both runtime-default server_ids and
        config aliases; a runtime-default id is a no-op at the config-pool layer."""
        gsrv = object()
        gm = _fake_global(
            configured={"gsrv"},
            toolsets={"gsrv": gsrv},
            tools=[{"alias": "gsrv", "name": "g_tool", "description": None}],
        )
        ws = self._workspace(workspace_dir, fake_auth, fake_llm_registry, gm)

        # A runtime-default id is not a config-pool alias -> gsrv stays.
        assert ws.mcp_toolsets(disabled_aliases={"runtime_default_mcp"}) == [gsrv]
        # Both in the set -> config alias filters, runtime-default id ignored here.
        assert ws.mcp_toolsets(disabled_aliases={"runtime_default_mcp", "gsrv"}) == []


async def test_workspace_discovers_skills_in_initialize_off_the_event_loop(
    workspace_dir: Path,
    fake_auth: object,
    fake_llm_registry: object,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Skill discovery parses every skill folder; it must not stall the loop."""
    import threading

    from local_runtime.workspace.capabilities import CapabilityRegistry

    _patch_pool(monkeypatch)
    threads: list[int] = []
    real_initialize = CapabilityRegistry.initialize

    def recording_initialize(self: CapabilityRegistry) -> None:
        threads.append(threading.get_ident())
        real_initialize(self)

    monkeypatch.setattr(CapabilityRegistry, "initialize", recording_initialize)
    skill = workspace_dir / ".cairnly" / "skills" / "pdf"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: pdf\ndescription: Read PDFs.\n---\nUse it.\n")

    ws = Workspace(
        workspace_id="ws_skills",
        workspace_root=workspace_dir,
        gateway_url="http://localhost:1234",
        auth=fake_auth,
        llm_registry=fake_llm_registry,
    )
    assert threads == []  # constructing a workspace does no discovery
    await ws.initialize()
    try:
        assert threads and threading.get_ident() not in threads
        assert ws.capabilities.skills_toolset is not None
        assert "pdf" in ws.capabilities.skills_toolset.skills
    finally:
        await ws.close()


async def test_a_watched_skills_change_reloads_skills_off_the_event_loop(
    workspace_dir: Path,
    fake_auth: object,
    fake_llm_registry: object,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The highest-frequency caller: every watched skill edit reloads skills."""
    import threading

    from local_runtime.workspace.capabilities import CapabilityRegistry
    from local_runtime.workspace.watch import ConfigChangeKind

    _patch_pool(monkeypatch)
    skill = workspace_dir / ".cairnly" / "skills" / "pdf"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: pdf\ndescription: Read PDFs.\n---\nUse it.\n")
    ws = Workspace(
        workspace_id="ws_reload",
        workspace_root=workspace_dir,
        gateway_url="http://localhost:1234",
        auth=fake_auth,
        llm_registry=fake_llm_registry,
    )
    await ws.initialize()
    try:
        threads: list[int] = []
        real_prepare = CapabilityRegistry.prepare

        def recording_prepare(self: CapabilityRegistry, **kwargs):
            threads.append(threading.get_ident())
            return real_prepare(self, **kwargs)

        monkeypatch.setattr(CapabilityRegistry, "prepare", recording_prepare)
        # An in-place edit that keeps size, inode and mtime: only a rescan sees it.
        skill_md = skill / "SKILL.md"
        before = skill_md.stat()
        with open(skill_md, "r+") as handle:
            handle.write(skill_md.read_text().replace("Read PDFs.", "Fill PDFs."))
        import os

        os.utime(skill_md, ns=(before.st_atime_ns, before.st_mtime_ns))

        await ws.refresh(frozenset({ConfigChangeKind.skills}))

        assert threads and threading.get_ident() not in threads
        assert ws.capabilities.skills_toolset.skills["pdf"].description == "Fill PDFs."
    finally:
        await ws.close()


async def test_a_cancelled_skills_refresh_publishes_nothing_and_invalidates_nothing(
    workspace_dir: Path,
    fake_auth: object,
    fake_llm_registry: object,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """New skills and the agent invalidation land together, or not at all."""
    import threading

    from local_runtime.workspace.capabilities import CapabilityRegistry
    from local_runtime.workspace.watch import ConfigChangeKind

    _patch_pool(monkeypatch)
    skill = workspace_dir / ".cairnly" / "skills" / "pdf"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: pdf\ndescription: Read PDFs.\n---\nUse it.\n")
    ws = Workspace(
        workspace_id="ws_cancel",
        workspace_root=workspace_dir,
        gateway_url="http://localhost:1234",
        auth=fake_auth,
        llm_registry=fake_llm_registry,
    )
    await ws.initialize()
    try:
        agent = MagicMock()
        ws.attach_chat_agent("chat1", agent)
        before = ws.capabilities.skills_toolset
        entered, release = threading.Event(), threading.Event()
        real_prepare = CapabilityRegistry.prepare

        def blocking_prepare(self: CapabilityRegistry, **kwargs):
            entered.set()
            release.wait(5)
            return real_prepare(self, **kwargs)

        monkeypatch.setattr(CapabilityRegistry, "prepare", blocking_prepare)
        task = asyncio.create_task(ws.refresh(frozenset({ConfigChangeKind.skills})))
        await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        release.set()
        await asyncio.sleep(0.2)  # let the abandoned worker finish

        assert ws.capabilities.skills_toolset is before
        agent.invalidate.assert_not_called()
    finally:
        await ws.close()

