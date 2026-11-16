from __future__ import annotations

import asyncio
from pathlib import Path

from local_runtime.filesystem.watch import FilesystemWatchService, change_payload
from watchfiles import Change


async def receive(queue, predicate=lambda _: True):
    async with asyncio.timeout(5):
        while True:
            event = await queue.get()
            if predicate(event):
                return event


async def test_real_disk_changes_are_scoped_batched_and_shared(tmp_path):
    root = tmp_path.resolve() / "project"
    root.mkdir()
    elsewhere = tmp_path.resolve() / "elsewhere"
    elsewhere.mkdir()
    events = {sid: asyncio.Queue() for sid in ("a", "b", "c")}

    async def emit(sid, payload):
        events[sid].put_nowait(payload)

    service = FilesystemWatchService(emit)
    try:
        await service.subscribe("a", "ws", root)
        assert (await receive(events["a"]))["resync"]
        original = service._watches["ws"]
        await service.subscribe("b", "ws", root)
        assert service._watches["ws"] is original
        assert (await receive(events["b"]))["resync"]
        await service.subscribe("c", "other", elsewhere)
        await receive(events["c"])

        file = root / "sample.py"
        file.write_text("first")
        for sid in ("a", "b"):
            change = await receive(events[sid], lambda e: "sample.py" in e["paths"])
            assert change["workspace_id"] == "ws"
            assert change["resync"] is False
        assert events["c"].empty(), "another workspace must not receive file paths"

        file.write_text("edited externally")
        await receive(events["a"], lambda e: "sample.py" in e["paths"])
        renamed = file.rename(root / "renamed.py")
        event = await receive(events["a"], lambda e: "renamed.py" in e["paths"])
        assert "sample.py" in event["paths"]
        renamed.unlink()
        await receive(events["a"], lambda e: "renamed.py" in e["paths"])

        await service.unsubscribe("a")
        assert service._watches["ws"] is original
        await service.unsubscribe("b", "ws")
        assert "ws" not in service._watches
        assert original.task.done()

        # Reopening must refresh even when changes occurred with no listener.
        (root / "offline.cpp").write_text("int main() {}")
        await service.subscribe("a", "ws", root)
        assert (await receive(events["a"], lambda e: e["resync"]))["paths"] == []
    finally:
        await service.close()
    assert not service._watches


async def test_disconnected_clients_and_closed_service_cannot_start_watchers(tmp_path):
    service = FilesystemWatchService(lambda *_: asyncio.sleep(0), connected=lambda _: False)
    await service.subscribe("gone", "ws", tmp_path)
    assert not service._watches
    await service.close()
    service._connected = lambda _: True
    await service.subscribe("new", "ws", tmp_path)
    assert not service._watches


async def test_deleted_workspace_root_can_recover(tmp_path):
    root = tmp_path.resolve() / "missing"
    events = asyncio.Queue()

    async def emit(_sid, data):
        events.put_nowait(data)

    service = FilesystemWatchService(emit)
    try:
        await service.subscribe("a", "ws", root)
        root.mkdir()
        assert (await receive(events))["resync"]
        (root / "recovered.txt").write_text("ready")
        await receive(events, lambda e: "recovered.txt" in e["paths"])
    finally:
        await service.close()


def test_payload_is_relative_bounded_and_excludes_other_roots():
    root = Path("/project")
    assert change_payload(root, {(Change.added, "/outside/secret")}) == {
        "paths": [],
        "resync": False,
    }
    assert change_payload(root, {(Change.deleted, "/project/a/b")}) == {
        "paths": ["a/b"],
        "resync": False,
    }
    burst = {(Change.added, f"/project/file-{i}") for i in range(1000)}
    assert change_payload(root, burst) == {"paths": [], "resync": True}


async def test_linked_worktree_metadata_emits_git_hints_without_external_paths(tmp_path):
    import subprocess

    root = tmp_path.resolve() / "repo"
    root.mkdir()

    def git(*args):
        return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()

    git("init")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
    )
    linked = tmp_path.resolve() / "linked"
    git("worktree", "add", "-b", "linked", str(linked))
    events = asyncio.Queue()

    async def emit(_sid, data):
        events.put_nowait(data)

    service = FilesystemWatchService(emit)
    try:
        await service.subscribe("a", "ws", linked)
        await receive(events, lambda e: e["resync"])
        # Shared refs live outside the linked workspace; no working files change.
        git("branch", "external-branch")
        event = await receive(events, lambda e: e.get("git") == "all")
        assert event["paths"] == []
        (linked / "new.txt").write_text("hello")
        subprocess.check_call(["git", "-C", str(linked), "add", "new.txt"])
        event = await receive(events, lambda e: e.get("git") == "index")
        assert all(not p.startswith("/") and ".." not in p.split("/") for p in event["paths"])
    finally:
        await service.close()


def test_files_watching_does_not_require_git(tmp_path, monkeypatch):
    from local_runtime.filesystem.watch import external_git_directories

    monkeypatch.setenv('PATH', '')
    assert external_git_directories(tmp_path) == ()


def test_external_git_noise_does_not_refresh_status(tmp_path):
    from local_runtime.filesystem.watch import external_git_scope

    metadata = tmp_path / '.git'
    changes = {(Change.modified, str(metadata / name)) for name in (
        'index.lock', 'refs/heads/main.lock', 'objects/aa/hash', 'logs/HEAD',
    )}
    assert external_git_scope(changes, (metadata,)) is None
