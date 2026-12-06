"""Integration: the workspace file watcher fires its callback when a tracked
config file changes (classified into config-change kinds), and ignores
untracked files."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest
from local_runtime.workspace.watch import ConfigChangeKind, WorkspaceWatchLoop

from tests._deadlines import budget, event

pytestmark = pytest.mark.workspace


async def test_watch_fires_on_tracked_file_change(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    (ws / ".cairnly").mkdir(parents=True)
    user_data = tmp_path / "userdata"
    user_data.mkdir()

    fired = asyncio.Event()
    received: list[frozenset[ConfigChangeKind]] = []

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:
        received.append(kinds)
        fired.set()

    loop = WorkspaceWatchLoop(
        workspace_root=ws,
        user_data_dir=user_data,
        on_change=on_change,
        debounce_ms=50,
    )
    loop.start()
    try:
        await event(fired, 30)  # initial reconciliation after watch setup
        received.clear()
        fired.clear()
        (ws / ".cairnly" / "permissions.json").write_text('{"rules": []}')
        await event(fired, 30)
    finally:
        await loop.stop()

    assert received
    # The change batch is classified — a permissions edit reports exactly that,
    # so the consumer doesn't have to treat it as a full config change.
    assert ConfigChangeKind.permissions in received[0]
    assert ConfigChangeKind.mcp not in received[0]
    assert not loop.is_running


async def test_watch_ignores_untracked_files(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    user_data = tmp_path / "userdata"
    user_data.mkdir()

    fired = asyncio.Event()

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:
        fired.set()

    loop = WorkspaceWatchLoop(
        workspace_root=ws,
        user_data_dir=user_data,
        on_change=on_change,
        debounce_ms=50,
    )
    loop.start()
    try:
        await event(fired, 30)
        fired.clear()
        # Not a tracked config file — must NOT trigger a refresh.
        (ws / "random.txt").write_text("not tracked")
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(fired.wait(), timeout=1.5)
    finally:
        await loop.stop()


async def test_a_skill_installed_from_staging_reloads_skills_once(tmp_path: Path) -> None:
    """Installs write a skill's files in .cairnly/.staging and rename the folder
    into .cairnly/skills: however many files, the open chat reloads skills once."""
    ws = tmp_path / "ws"
    (ws / ".cairnly" / "skills").mkdir(parents=True)
    user_data = tmp_path / "userdata"
    user_data.mkdir()

    fired = asyncio.Event()
    received: list[frozenset[ConfigChangeKind]] = []

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:
        received.append(kinds)
        fired.set()

    loop = WorkspaceWatchLoop(workspace_root=ws, user_data_dir=user_data, on_change=on_change, debounce_ms=50)
    loop.start()
    try:
        await event(fired, 30)
        received.clear()
        fired.clear()
        staged = ws / ".cairnly" / ".staging" / f"foo.new-{'a' * 32}"
        (staged / "refs").mkdir(parents=True)
        (staged / "SKILL.md").write_text("---\nname: foo\ndescription: x\n---\n")
        for index in range(5):
            (staged / "refs" / f"{index}.md").write_text("x")
            await asyncio.sleep(0.1)  # slower than the debounce, like a download
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(fired.wait(), timeout=1.0)
        os.replace(staged, ws / ".cairnly" / "skills" / "foo")
        await event(fired, 30)
        await asyncio.sleep(1.0)
    finally:
        await loop.stop()

    assert received == [frozenset({ConfigChangeKind.skills})]


def test_classify_maps_paths_to_config_kinds(tmp_path: Path) -> None:
    """Unit: path -> category mapping, next to the tracked-path definitions."""
    ws = tmp_path / "ws"
    (ws / ".cairnly").mkdir(parents=True)
    user_data = tmp_path / "userdata"
    user_data.mkdir()

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:  # pragma: no cover
        pass

    loop = WorkspaceWatchLoop(
        workspace_root=ws, user_data_dir=user_data, on_change=on_change
    )

    assert loop._classify(ws / ".cairnly" / "mcp.json") is ConfigChangeKind.mcp
    assert loop._classify(ws / ".mcp.json") is ConfigChangeKind.mcp
    assert loop._classify(ws / "mcp.json") is ConfigChangeKind.mcp
    # The global mcp.json is the GlobalMcpService's file now — the workspace
    # loop must ignore it, or every workspace would refresh on global edits
    # the global service already handles.
    assert loop._classify(user_data / "mcp.json") is None
    assert loop._classify(ws / ".cairnly" / "Agents.md") is ConfigChangeKind.context
    assert loop._classify(ws / "AGENTS.md") is ConfigChangeKind.context
    assert loop._classify(ws / "CLAUDE.md") is ConfigChangeKind.context
    assert (
        loop._classify(ws / ".cairnly" / "permissions.json")
        is ConfigChangeKind.permissions
    )
    assert (
        loop._classify(ws / ".cairnly" / "skills" / "foo" / "SKILL.md")
        is ConfigChangeKind.skills
    )
    assert loop._classify(ws / ".cairnly/agents/Agent_Name.agent.md") is ConfigChangeKind.subagents
    assert loop._classify(ws / ".cairnly/agents") is ConfigChangeKind.subagents
    assert loop._classify(ws / "random.txt") is None


@pytest.mark.parametrize("directory_exists", [True, False])
async def test_subagent_profile_create_edit_delete_notifies(tmp_path, monkeypatch, directory_exists):
    monkeypatch.setenv("WATCHFILES_FORCE_POLLING", "true")
    monkeypatch.setenv("WATCHFILES_POLL_DELAY_MS", "50")
    received = asyncio.Queue()

    async def on_change(kinds):
        await received.put(kinds)

    loop = WorkspaceWatchLoop(workspace_root=tmp_path, user_data_dir=tmp_path,
                              on_change=on_change, debounce_ms=50)
    # Isolate this integration test from the developer's global config tree.
    monkeypatch.setattr(loop, "_watch_roots", lambda: [tmp_path])
    profile = tmp_path / ".cairnly/agents/Test_Runner.agent.md"
    if directory_exists:
        profile.parent.mkdir(parents=True)
    loop.start()
    try:
        await asyncio.wait_for(received.get(), budget(30))  # startup resync
        profile.parent.mkdir(parents=True, exist_ok=True)
        profile.write_text("---\ndescription: Tests\n---\nRun tests.")
        assert ConfigChangeKind.subagents in await asyncio.wait_for(received.get(), budget(30))
        await asyncio.sleep(0.2)
        while not received.empty():
            received.get_nowait()
        modified = profile.stat().st_mtime + 2
        profile.write_text("---\ndescription: Tests\n---\nRun updated tests.")
        # Polling backends may compare modification times at whole-second precision.
        os.utime(profile, (modified, modified))
        assert ConfigChangeKind.subagents in await asyncio.wait_for(received.get(), budget(30))
        await asyncio.sleep(0.2)
        while not received.empty():
            received.get_nowait()
        profile.unlink()
        assert ConfigChangeKind.subagents in await asyncio.wait_for(received.get(), budget(30))
    finally:
        await loop.stop()


@pytest.mark.parametrize('source', ['mcp.json', '.mcp.json', '.cairnly/mcp.json', 'external/custom.json'])
async def test_mcp_sources_create_edit_delete_notify(tmp_path, monkeypatch, source):
    monkeypatch.setenv('WATCHFILES_FORCE_POLLING', 'true')
    monkeypatch.setenv('WATCHFILES_POLL_DELAY_MS', '50')
    # Exercise the real watch-root selection without watching user config trees.
    monkeypatch.setattr(Path, 'home', lambda: tmp_path / 'home')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    external = source.startswith('external/')
    path = (tmp_path if external else workspace) / source
    path.parent.mkdir(parents=True, exist_ok=True)
    received = asyncio.Queue()

    async def on_change(kinds):
        await received.put(kinds)

    loop = WorkspaceWatchLoop(workspace_root=workspace, user_data_dir=workspace,
                              mcp_config_path=path if external else None,
                              on_change=on_change, debounce_ms=50)
    loop.start()
    try:
        await asyncio.wait_for(received.get(), budget(30))  # startup resync
        path.write_text('{"mcpServers":{}}')
        assert ConfigChangeKind.mcp in await asyncio.wait_for(received.get(), budget(30))
        await asyncio.sleep(0.2)
        while not received.empty():
            received.get_nowait()
        modified = path.stat().st_mtime + 2
        path.write_text('{"servers":{}}')
        os.utime(path, (modified, modified))
        assert ConfigChangeKind.mcp in await asyncio.wait_for(received.get(), budget(30))
        await asyncio.sleep(0.2)
        while not received.empty():
            received.get_nowait()
        path.unlink()
        assert ConfigChangeKind.mcp in await asyncio.wait_for(received.get(), budget(30))
    finally:
        await loop.stop()


async def test_readiness_reloads_nothing_already_loaded(tmp_path: Path) -> None:
    """A workspace that just loaded its config is not reloaded, nor its chats rebuilt."""
    ws = tmp_path / "ws"
    (ws / ".cairnly" / "skills" / "demo").mkdir(parents=True)
    (ws / ".cairnly" / "skills" / "demo" / "SKILL.md").write_text("# Demo\n")
    user_data = tmp_path / "userdata"
    user_data.mkdir()
    received: list[frozenset[ConfigChangeKind]] = []
    fired = asyncio.Event()

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:
        received.append(kinds)
        fired.set()

    loop = WorkspaceWatchLoop(workspace_root=ws, user_data_dir=user_data, on_change=on_change, debounce_ms=50)
    ready = asyncio.Event()
    unchanged = loop._unchanged_since_loaded

    async def readiness() -> bool:
        result = await unchanged()
        ready.set()
        return result

    loop._unchanged_since_loaded = readiness
    await loop.mark_loaded()
    loop.start()
    try:
        await event(ready, 30)
        await asyncio.sleep(0.3)
        assert received == []
        # Still watching: a later edit is reported as what it is.
        (ws / ".cairnly" / "permissions.json").write_text('{"rules": []}')
        await event(fired, 30)
    finally:
        await loop.stop()
    assert received[0] == frozenset({ConfigChangeKind.permissions})


async def test_readiness_reconciles_what_changed_while_loading(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    (ws / ".cairnly").mkdir(parents=True)
    user_data = tmp_path / "userdata"
    user_data.mkdir()
    received: list[frozenset[ConfigChangeKind]] = []
    fired = asyncio.Event()

    async def on_change(kinds: frozenset[ConfigChangeKind]) -> None:
        received.append(kinds)
        fired.set()

    loop = WorkspaceWatchLoop(workspace_root=ws, user_data_dir=user_data, on_change=on_change, debounce_ms=50)
    await loop.mark_loaded()
    # Written after the workspace read its config, before anything watched.
    skill = ws / ".cairnly" / "skills" / "new"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("# New\n")
    loop.start()
    try:
        await event(fired, 30)
    finally:
        await loop.stop()
    assert received[0] == frozenset(ConfigChangeKind)
