"""Settings → Storage in the runtime: scan, classify, re-check, remove, serve."""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.storage_usage import http_router
from local_runtime.storage_usage.classify import KnownInstance, annotate, categorize, find_node
from local_runtime.storage_usage.cleanup import (
    RECENTLY_WRITTEN_SECONDS,
    RemovalContext,
    StoragePaths,
    plan_removal,
)
from local_runtime.storage_usage.instances import known_instances, lock_is_live
from local_runtime.storage_usage.removal import RemovalJob, remove_path
from local_runtime.storage_usage.scan import ScanLimits, scan_tree
from local_runtime.storage_usage.service import (
    RemovalRunningError,
    StorageService,
    git_facts,
    measure_chats,
    measure_worktrees,
)

DAY = 24 * 60 * 60


def _file(path: Path, size: int = 1) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)
    return path


def _age(path: Path, seconds: float = DAY) -> None:
    """Backdate everything under ``path`` so it reads as written long ago."""
    when = time.time() - seconds
    for root, folders, files in os.walk(path):
        for name in files + folders:
            os.utime(os.path.join(root, name), (when, when))
    os.utime(path, (when, when))


def _instance(paths: StoragePaths, id: str, version: str, live: bool, client: str = "desktop") -> KnownInstance:
    return KnownInstance(
        id=id,
        version=version,
        client=client,
        dir=os.path.join(paths.runtime_home, "instances", id),
        logs_dir=os.path.join(paths.log_root, "runtime", id),
        live=live,
    )


@pytest.fixture
def home(tmp_path: Path) -> StoragePaths:
    """A data folder with this runtime's build (26.1009.2), a build a live runtime
    runs (26.929.4), two unused ones (one being installed now), logs and chats."""
    cairnly = tmp_path / ".cairnly"
    paths = StoragePaths(
        cairnly_home=str(cairnly),
        runtime_home=str(cairnly / "runtime"),
        log_root=str(cairnly / "logs"),
        data_dir=str(cairnly),
        legacy_runtime_home=str(tmp_path / ".cairnly-runtime"),
        worktrees_root=str(tmp_path / ".cairnly-workspaces" / "worktrees"),
    )
    versions = cairnly / "runtime" / "versions"
    for version in ("26.1009.2", "26.929.4", "26.917.1", "26.916.1"):
        _file(versions / version / "pyapp" / "bin" / "python3", 64 * 1024)
        _file(cairnly / "runtime" / "registry" / "versions" / f"{version}.json")
    _file(cairnly / "runtime" / "registry" / "instances" / "old-cli.json")
    _file(cairnly / "runtime" / "instances" / "old-cli" / "runtime.startup.json")
    for log_id in ("own", "live-cli", "old-cli", "orphan", "fresh"):
        _file(cairnly / "logs" / "runtime" / log_id / "runtime.log", 4 * 1024)
    _file(cairnly / "logs" / "runtime" / "orphan" / "runtime.log.1", 8 * 1024)
    _file(cairnly / "logs" / "desktop" / "main.log")
    _file(cairnly / "logs" / "desktop" / "main.1.log")
    _file(cairnly / "workspaces" / "ws_1" / "chats" / "chat_1" / "segment-000.jsonl", 16 * 1024)
    _file(cairnly / "workspaces" / "ws_1" / "chats" / "chat_2" / "segment-000.jsonl", 4 * 1024)
    _file(cairnly / "cairnly.db", 12 * 1024)
    _file(tmp_path / ".cairnly-runtime" / "versions" / "0.9" / "python", 8 * 1024)
    _age(tmp_path)
    # Being installed or written right now.
    _file(versions / "26.916.1" / "pyapp" / "lib" / "new.py")
    _file(cairnly / "logs" / "runtime" / "fresh" / "access.log")
    return paths


def _context(paths: StoragePaths) -> RemovalContext:
    return RemovalContext(
        paths=paths,
        current_version="26.1009.2",
        own_logs_dir=os.path.join(paths.log_root, "runtime", "own"),
        instances=[
            _instance(paths, "live-cli", "26.929.4", True, "cli"),
            _instance(paths, "old-cli", "26.917.1", False, "cli"),
        ],
        now=time.time(),
    )


def test_scan_sums_sizes_largest_first_counts_hard_links_once_and_summarises_deep_folders(tmp_path: Path) -> None:
    _file(tmp_path / "small" / "a.bin", 4 * 1024)
    big = _file(tmp_path / "big" / "nested" / "deeper" / "b.bin", 64 * 1024)
    for name, size in (("one", 4), ("two", 8), ("three", 12)):
        _file(tmp_path / "many" / name, size * 1024)
    os.link(big, tmp_path / "small" / "b-link.bin")

    result = scan_tree(str(tmp_path), ScanLimits(max_depth=2, max_children=2))
    assert result.file_count == 6
    assert result.total_bytes == result.tree["bytes"]
    assert [child["name"] for child in result.tree["children"]] == ["big", "many"]
    assert result.tree["hiddenChildren"]["count"] == 1
    assert result.total_bytes < 2 * 64 * 1024 + 28 * 1024, "the hard link shares b.bin's blocks"
    nested = result.tree["children"][0]["children"][0]
    assert nested["name"] == "nested" and "children" not in nested, "below max_depth folders are summed"


def test_categories_and_which_builds_and_logs_are_still_used(home: StoragePaths) -> None:
    tree = scan_tree(home.cairnly_home).tree
    categories = {category["id"]: category for category in categorize(tree, home.runtime_home)}
    assert set(categories) >= {"runtime", "projects", "databases", "logs"}
    assert sum(category["bytes"] for category in categories.values()) == sum(child["bytes"] for child in tree["children"])

    context = _context(home)
    annotations = annotate(
        tree,
        runtime_home=home.runtime_home,
        log_root=home.log_root,
        current_version=context.current_version,
        own_logs_dir=context.own_logs_dir,
        instances=context.instances,
    )
    versions = os.path.join(home.runtime_home, "versions")
    logs = os.path.join(home.log_root, "runtime")
    assert annotations[os.path.join(versions, "26.1009.2")]["reason"] == "current-runtime"
    assert annotations[os.path.join(versions, "26.929.4")] == {"usage": "in-use", "reason": "running-runtime", "label": "cli 26.929.4"}
    assert annotations[os.path.join(versions, "26.917.1")]["usage"] == "unused"
    assert annotations[os.path.join(logs, "own")]["usage"] == "in-use", "this runtime's own logs"
    assert annotations[os.path.join(logs, "live-cli")]["usage"] == "in-use"
    assert annotations[os.path.join(logs, "old-cli")] == {"usage": "unused", "reason": "inactive-logs", "label": "cli 26.917.1"}
    assert annotations[os.path.join(home.log_root, "desktop", "main.1.log")]["reason"] == "rotated-log"
    assert find_node(tree, os.path.join(versions, "26.917.1"))["name"] == "26.917.1"


def test_known_instances_come_from_the_registry_and_lock_files(tmp_path: Path) -> None:
    runtime_home, log_root = tmp_path / "runtime", tmp_path / "logs"
    record = {
        "schemaVersion": 1,
        "instanceId": "abc",
        "runtimeVersion": "26.1009.2",
        "client": "desktop",
        "scope": "user-default",
        "paths": {"instanceDir": str(runtime_home / "instances" / "abc"), "logDir": str(log_root / "runtime" / "abc")},
    }
    _file(runtime_home / "registry" / "instances" / "abc.json").write_text(json.dumps(record))
    _file(runtime_home / "instances" / "abc" / "runtime.lock").write_text(json.dumps({"pid": os.getpid()}))
    _file(runtime_home / "instances" / "def" / "runtime.lock").write_text(json.dumps({"pid": 2**31 - 2, "version": "26.917.1"}))
    _file(runtime_home / "runtime-instances" / "26.626.0" / "desktop" / "user-default" / "runtime.lock").write_text("{}")

    instances = {item.id: item for item in known_instances(runtime_home, log_root)}
    assert set(instances) == {"abc", "def", "user-default"}
    assert instances["abc"].live and instances["abc"].client == "desktop"
    assert not instances["def"].live and instances["def"].version == "26.917.1"
    assert instances["def"].logs_dir == str(log_root / "runtime" / "def")
    assert not lock_is_live(None) and not lock_is_live({"pid": "1"})


def test_a_removal_keeps_what_is_in_use_written_recently_or_not_removable(home: StoragePaths) -> None:
    versions = os.path.join(home.runtime_home, "versions")
    logs = os.path.join(home.log_root, "runtime")
    requested = [
        os.path.join(versions, "26.1009.2"),
        os.path.join(versions, "26.929.4"),
        os.path.join(versions, "26.917.1"),
        os.path.join(versions, "26.916.1"),
        os.path.join(logs, "own"),
        os.path.join(logs, "live-cli"),
        os.path.join(logs, "orphan"),
        os.path.join(logs, "orphan", "runtime.log.1"),
        os.path.join(logs, "fresh"),
        os.path.join(home.log_root, "desktop", "main.1.log"),
        home.legacy_runtime_home,
        os.path.join(home.cairnly_home, "cairnly.db"),
        "relative/path",
    ]
    planned, kept = plan_removal(requested, _context(home))
    assert {item.path: item.reason for item in planned} == {
        os.path.join(versions, "26.917.1"): "old-runtime",
        os.path.join(logs, "orphan"): "inactive-logs",
        os.path.join(home.log_root, "desktop", "main.1.log"): "rotated-log",
        home.legacy_runtime_home: "legacy-home",
    }
    assert {item["path"]: item["reason"] for item in kept} == {
        os.path.join(versions, "26.1009.2"): "in-use",
        os.path.join(versions, "26.929.4"): "in-use",
        os.path.join(versions, "26.916.1"): "recently-written",
        os.path.join(logs, "own"): "in-use",
        os.path.join(logs, "live-cli"): "in-use",
        os.path.join(logs, "fresh"): "recently-written",
        os.path.join(home.cairnly_home, "cairnly.db"): "not-removable",
        "relative/path": "not-removable",
    }
    old = next(item for item in planned if item.reason == "old-runtime")
    assert os.path.join(home.runtime_home, "registry", "versions", "26.917.1.json") in old.companions
    assert os.path.join(home.runtime_home, "instances", "old-cli") in old.companions
    assert RECENTLY_WRITTEN_SECONDS == 15 * 60


def test_removing_renames_first_and_a_job_reports_each_path(home: StoragePaths, tmp_path: Path) -> None:
    leftover = Path(home.legacy_runtime_home).parent / ".removing-.cairnly-runtime-1-2"
    _file(leftover / "versions" / "0.8" / "python")
    _age(leftover)
    planned, kept = plan_removal(
        [os.path.join(home.runtime_home, "versions", "26.917.1"), str(leftover)], _context(home)
    )
    assert not kept and len(planned) == 2
    job = RemovalJob(planned=planned, kept=kept, sizes={planned[0].path: 123})
    job.run()
    snapshot = job.snapshot()
    assert snapshot["finished"] and snapshot["done"] == snapshot["total"] == 2
    assert snapshot["result"]["removed"][0] == {"path": planned[0].path, "bytes": 123}
    assert not os.path.exists(planned[0].path) and not leftover.exists()
    assert not os.path.exists(os.path.join(home.runtime_home, "registry", "versions", "26.917.1.json"))
    assert [name for name in os.listdir(os.path.join(home.runtime_home, "versions")) if name.startswith(".removing-")] == []
    assert remove_path(str(tmp_path / "already-gone")) is None


def test_measuring_chats_and_worktrees(home: StoragePaths, tmp_path: Path) -> None:
    chats = measure_chats(os.path.join(home.data_dir, "workspaces"))
    assert [(item["workspaceId"], item["chatId"]) for item in chats] == [("ws_1", "chat_1"), ("ws_1", "chat_2")]
    assert chats[0]["bytes"] >= 16 * 1024

    repo = tmp_path / "repo"
    git_dir = repo / ".git" / "worktrees" / "feature"
    _file(git_dir / "HEAD").write_text("ref: refs/heads/feat/storage\n")
    _file(git_dir / "commondir").write_text("../..\n")
    feature = Path(home.worktrees_root) / "repo-1a2b3c4d" / "feature"
    _file(feature / ".git").write_text(f"gitdir: {git_dir}\n")
    _file(feature / "node_modules" / "big.js", 64 * 1024)
    _file(Path(home.worktrees_root) / "repo-1a2b3c4d" / "detached" / "notes.txt")
    measured = measure_worktrees(home.worktrees_root)
    assert [(item["name"], item["branch"], item["repositoryRoot"]) for item in measured] == [
        ("feature", "feat/storage", str(repo.resolve())),
        ("detached", None, None),
    ]
    assert git_facts(str(tmp_path / "missing")) == {"branch": None, "repositoryRoot": None}


def test_a_folder_deleted_while_measuring_is_left_out(home: StoragePaths, monkeypatch) -> None:
    from local_runtime.storage_usage import service as service_module

    original = service_module.measure

    def vanishing(path: str):
        if path.endswith(("chat_1", "detached")):
            raise FileNotFoundError(path)
        return original(path)

    monkeypatch.setattr(service_module, "measure", vanishing)
    _file(Path(home.worktrees_root) / "repo-1a2b3c4d" / "detached" / "notes.txt")
    _file(Path(home.worktrees_root) / "repo-1a2b3c4d" / "feature" / "notes.txt")
    assert [item["chatId"] for item in measure_chats(os.path.join(home.data_dir, "workspaces"))] == ["chat_2"]
    assert [item["name"] for item in measure_worktrees(home.worktrees_root)] == ["feature"]


def _service(home: StoragePaths) -> StorageService:
    async def chat_facts():
        return (
            [{"chatId": "chat_1", "workspaceId": "ws_1", "title": "Big", "status": "archived", "updatedAt": "2026-09-01T00:00:00Z"}],
            [{"id": "ws_1", "root": "/w", "internal": False}],
        )

    return StorageService(
        paths=lambda: home,
        chat_facts=chat_facts,
        current_version=lambda: "26.1009.2",
        own_logs_dir=lambda: os.path.join(home.log_root, "runtime", "own"),
    )


async def test_the_service_reports_reuses_and_removes_in_the_background(home: StoragePaths) -> None:
    service = _service(home)
    first, second = await asyncio.gather(service.report(), service.report())
    assert first is second, "concurrent requests share one scan"
    assert first["currentRuntimeVersion"] == "26.1009.2"
    assert [location["path"] for location in first["otherLocations"]] == [home.legacy_runtime_home]
    assert first["annotations"][home.legacy_runtime_home]["reason"] == "legacy-home"
    chat = next(item for item in first["chats"] if item["chatId"] == "chat_1")
    assert (chat["title"], chat["status"]) == ("Big", "archived")
    assert next(item for item in first["chats"] if item["chatId"] == "chat_2")["status"] is None
    assert await service.report() is first

    old = os.path.join(home.runtime_home, "versions", "26.917.1")
    started = await service.start_removal([old, os.path.join(home.runtime_home, "versions", "26.1009.2")])
    assert started["total"] == 1
    for _ in range(200):
        snapshot = service.removal(started["id"])
        if snapshot["finished"]:
            break
        await asyncio.sleep(0.02)
    result = snapshot["result"]
    assert [item["path"] for item in result["removed"]] == [old]
    assert result["freedBytes"] > 0
    assert result["kept"] == [{"path": os.path.join(home.runtime_home, "versions", "26.1009.2"), "reason": "in-use"}]
    assert (await service.report()) is not first, "a removal makes the next report scan again"

    with pytest.raises(ValueError):
        await service.scan_path(os.path.dirname(home.cairnly_home))


async def test_only_one_removal_starts_even_when_two_arrive_together(home: StoragePaths) -> None:
    service = _service(home)
    await service.report()
    old = os.path.join(home.runtime_home, "versions", "26.917.1")
    results = await asyncio.gather(service.start_removal([old]), service.start_removal([old]), return_exceptions=True)
    assert sum(isinstance(result, RemovalRunningError) for result in results) == 1
    started = next(result for result in results if isinstance(result, dict))
    for _ in range(200):
        if service.removal(started["id"])["finished"]:
            break
        await asyncio.sleep(0.02)
    # Once it has finished, another may start.
    await service.start_removal([old])


async def test_http_routes(home: StoragePaths) -> None:
    app = FastAPI()
    app.state.storage_service = _service(home)
    app.include_router(http_router.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://runtime.test") as client:
        report = (await client.get("/api/storage")).json()
        assert report["root"] == home.cairnly_home
        node = await client.post("/api/storage/scan-path", json={"path": os.path.join(home.runtime_home, "versions")})
        assert node.status_code == 200 and len(node.json()["children"]) == 4
        assert (await client.post("/api/storage/scan-path", json={"path": "/"})).status_code == 400
        assert (await client.get("/api/storage/worktrees")).json()["worktrees"] == []
        job = (await client.post("/api/storage/removals", json={"paths": [home.legacy_runtime_home]})).json()
        assert (await client.get("/api/storage/removals/missing")).status_code == 404
        for _ in range(200):
            snapshot = (await client.get(f"/api/storage/removals/{job['id']}")).json()
            if snapshot["finished"]:
                break
            await asyncio.sleep(0.02)
        assert [item["path"] for item in snapshot["result"]["removed"]] == [home.legacy_runtime_home]
