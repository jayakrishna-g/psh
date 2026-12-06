"""What runtime.version_pruning may delete, and above all what it may not.

The job deletes whole runtime installs, so these tests pin its reach on a real
directory tree: it keeps the version it runs from and the one used most
recently before it, removes the other version directories, and touches
nothing else — not the toolchain, not a symlink, not a version a live runtime
still uses, and nothing at all when it cannot tell which version is current.
"""

from __future__ import annotations

import importlib
import json
import os
import stat
import subprocess
import sys
import time
from datetime import timedelta
from pathlib import Path

import pytest
from local_runtime.runtime import version_retention
from local_runtime.runtime.version_retention import prune_old_runtime_versions
from local_runtime.scheduler import runner as runner_module
from local_runtime.scheduler import shared as shared_module
from structlog.testing import capture_logs

CURRENT = "26.1008.0-beta.24"
PREVIOUS = "26.1008.0-beta.22"
OLD = ["26.1001.0-beta.3", "26.915.0", "26.826.0-beta.70"]
DAY = 24 * 60 * 60


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    """A runtime home with five installed versions, this process "running"
    from CURRENT. PREVIOUS was used most recently before it."""
    root = tmp_path / "runtime"
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(root))
    now = time.time()
    _install(root, CURRENT, used=now)
    _install(root, PREVIOUS, used=now - DAY)
    for age, name in enumerate(OLD, start=2):
        _install(root, name, used=now - age * DAY)
    _run_from(monkeypatch, root, CURRENT)
    return root


def _install(root: Path, name: str, *, used: float, record: bool = True) -> Path:
    """A version the way the desktop stages one: launcher, unpacked Python
    environment, registry record."""
    version = root / "versions" / name
    launcher = version / "packaged" / "win32-x64" / "runtime.exe"
    launcher.parent.mkdir(parents=True)
    launcher.write_bytes(b"launcher")
    package = version / "pyapp" / "win32-x64" / "pyapp" / "Lib" / "site-packages" / "pkg"
    package.mkdir(parents=True)
    (package / "module.py").write_text("x = 1")
    (version / "pyapp" / "win32-x64" / "pyapp" / "python.exe").write_bytes(b"python")
    os.utime(version, (used, used))
    if record:
        path = root / "registry" / "versions" / f"{name}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"runtimeVersion": name, "state": "staged"}))
        os.utime(path, (used, used))
    return version


def _run_from(monkeypatch, root: Path, name: str) -> None:
    executable = root / "versions" / name / "pyapp" / "win32-x64" / "pyapp" / "python.exe"
    monkeypatch.setattr(version_retention, "_executable", lambda: executable)


def _installed(root: Path) -> set[str]:
    return {child.name for child in (root / "versions").iterdir()}


def test_only_the_current_and_the_previous_version_are_kept(home):
    prune_old_runtime_versions()

    assert _installed(home) == {CURRENT, PREVIOUS}
    # What is kept is whole.
    assert (home / "versions" / PREVIOUS / "packaged" / "win32-x64" / "runtime.exe").exists()
    # A removed version's registry record goes with it; the kept ones stay.
    records = {path.name for path in (home / "registry" / "versions").iterdir()}
    assert records == {f"{CURRENT}.json", f"{PREVIOUS}.json"}


def test_previous_means_most_recently_used_not_highest_number(home):
    """Version numbers collide across branches; the desktop rewrites a
    version's registry record each time it launches it."""
    oldest_number = OLD[1]  # 26.915.0: an old number, launched an hour ago
    recent = time.time() - 3600
    record = home / "registry" / "versions" / f"{oldest_number}.json"
    os.utime(record, (recent, recent))

    prune_old_runtime_versions()

    assert _installed(home) == {CURRENT, oldest_number}


def test_nothing_is_removed_when_not_running_from_a_version(home, monkeypatch):
    """From source, or a test: no telling which version is in use."""
    monkeypatch.setattr(version_retention, "_executable", lambda: Path(sys.executable))
    before = _installed(home)

    prune_old_runtime_versions()

    assert _installed(home) == before


def test_a_version_a_live_runtime_points_at_is_kept(home):
    busy, stale = OLD[0], OLD[1]
    for instance, name, pid in (("a1", busy, os.getpid()), ("b2", stale, _dead_pid())):
        lock = home / "instances" / instance / "runtime.lock"
        lock.parent.mkdir(parents=True)
        lock.write_text(json.dumps({"pid": pid, "version": name}))

    prune_old_runtime_versions()

    assert _installed(home) == {CURRENT, PREVIOUS, busy}  # the dead one's is removed


def test_a_live_runtimes_launcher_path_protects_its_version(home):
    busy = OLD[2]
    launcher = home / "versions" / busy / "packaged" / "win32-x64" / "runtime.exe"
    lock = home / "instances" / "c3" / "runtime.lock"
    lock.parent.mkdir(parents=True)
    lock.write_text(json.dumps({"pid": os.getpid(), "pyapp_launcher": str(launcher)}))

    prune_old_runtime_versions()

    assert busy in _installed(home)


def test_a_version_that_cannot_be_renamed_is_left_whole(home, monkeypatch):
    """On Windows a version in use cannot be renamed: it is skipped, never
    half-deleted, and its registry record stays."""
    locked = OLD[0]
    real_rename = os.rename

    def rename(src, dst):
        if Path(src).name == locked:
            raise PermissionError(5, "Access is denied")
        real_rename(src, dst)

    monkeypatch.setattr(version_retention.os, "rename", rename)

    prune_old_runtime_versions()

    assert _installed(home) == {CURRENT, PREVIOUS, locked}
    assert (home / "versions" / locked / "packaged" / "win32-x64" / "runtime.exe").exists()
    assert (home / "registry" / "versions" / f"{locked}.json").exists()


def test_only_version_named_directories_under_versions_are_touched(tmp_path, home):
    versions = home / "versions"
    untouchable = [
        versions / "26.701.0",  # a version name, but a file
        versions / "current" / "inside",  # directories that are not version names
        versions / "26.1008.0-beta.24.bak" / "inside",
        versions / "latest-26.1.0" / "inside",
        home / "toolchain" / "versions" / "uv" / "0.12.15" / "uv.exe",  # another "versions"
        home / "toolchain" / "versions" / "26.1.0" / "tool.exe",
        home / "cache" / "26.1.0" / "blob",
        home / "instances" / "d4" / "runtime.launch.json",
    ]
    for path in untouchable:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("keep")

    prune_old_runtime_versions()

    assert all(path.exists() for path in untouchable)
    assert {CURRENT, PREVIOUS} <= _installed(home)
    assert not any(name in _installed(home) for name in OLD)


def test_a_symlinked_version_is_never_followed_or_removed(tmp_path, home):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "precious").write_text("keep")
    long_ago = time.time() - 400 * DAY  # old, so it is never the "previous" one that is kept
    os.utime(elsewhere, (long_ago, long_ago))
    link = home / "versions" / "26.701.0"
    try:
        link.symlink_to(elsewhere, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks need privileges on this platform")

    prune_old_runtime_versions()

    assert link.is_symlink()
    assert (elsewhere / "precious").exists()


def test_read_only_files_do_not_stop_a_delete(home):
    stubborn = home / "versions" / OLD[0] / "pyapp" / "win32-x64" / "pyapp" / "python.exe"
    os.chmod(stubborn, stat.S_IREAD)

    prune_old_runtime_versions()

    assert OLD[0] not in _installed(home)
    assert not any(".pruning-" in name for name in _installed(home))


def test_an_interrupted_delete_is_finished_next_run(home):
    leftover = home / "versions" / f".{OLD[0]}.pruning-123-456"
    (leftover / "pyapp").mkdir(parents=True)
    (leftover / "pyapp" / "half.pyd").write_bytes(b"x")

    prune_old_runtime_versions()

    assert not leftover.exists()


def test_a_run_stops_at_its_budget_and_leaves_the_rest(home, monkeypatch):
    monkeypatch.setattr(version_retention, "PRUNE_BUDGET", timedelta(0))

    prune_old_runtime_versions()

    assert _installed(home) == {CURRENT, PREVIOUS, *OLD}  # nothing started, nothing lost


def test_the_downloaded_binary_cache_follows_the_same_rule(home):
    cache = home / "runtime-bin-cache"
    for name in (CURRENT, PREVIOUS, OLD[0]):
        (cache / name / "runtime-bin").mkdir(parents=True)
        (cache / name / "runtime-bin" / "cairnly-runtime").write_bytes(b"elf")
    (cache / "index.json").write_text("{}")

    prune_old_runtime_versions()

    assert {child.name for child in cache.iterdir()} == {CURRENT, PREVIOUS, "index.json"}


def _completion(logs) -> dict:
    return next(entry for entry in logs if entry["event"] == "runtime_version_prune_complete")


def test_a_run_with_nothing_to_do_still_says_so(home):
    prune_old_runtime_versions()  # clears the backlog
    with capture_logs() as logs:
        prune_old_runtime_versions()

    done = _completion(logs)
    assert (done["removed"], done["left_for_next_run"], done["pending_deletes"]) == ([], 0, 0)


def test_the_least_recently_used_versions_go_first(home, monkeypatch):
    """Alphabetical order would start with OLD[0]; the oldest by use is OLD[2]."""
    order: list[str] = []
    monkeypatch.setattr(
        version_retention, "_remove", lambda path, deadline=None: order.append(path.name) or True
    )

    prune_old_runtime_versions()

    assert order == [OLD[2], OLD[1], OLD[0]]


def test_the_binary_cache_is_not_starved_by_a_backlog(home, monkeypatch):
    """Cache entries go before installs, and are reported."""
    cache = home / "runtime-bin-cache"
    (cache / OLD[0] / "runtime-bin").mkdir(parents=True)
    order: list[str] = []
    real_remove = version_retention._remove

    def remove(path, deadline=None):
        order.append(path.parent.name)
        return real_remove(path, deadline)

    monkeypatch.setattr(version_retention, "_remove", remove)
    with capture_logs() as logs:
        prune_old_runtime_versions()

    assert order[0] == "runtime-bin-cache" and set(order[1:]) == {"versions"}
    assert _completion(logs)["cache_removed"] == [OLD[0]]


def test_a_version_a_running_process_was_started_from_is_kept(home, monkeypatch):
    """No readable instance lock (macOS and Linux would rename it under a live
    interpreter), but a process's executable lies in that version."""
    exe = home / "versions" / OLD[0] / "pyapp" / "win32-x64" / "pyapp" / "python.exe"

    class Process:
        info = {"exe": str(exe)}

    monkeypatch.setattr(version_retention.psutil, "process_iter", lambda attrs: [Process()])

    prune_old_runtime_versions()

    assert OLD[0] in _installed(home)
    assert not {OLD[1], OLD[2]} & _installed(home)


def test_an_interrupted_cache_delete_is_finished_too(home):
    leftover = home / "runtime-bin-cache" / f".{OLD[0]}.pruning-123-456"
    (leftover / "runtime-bin").mkdir(parents=True)
    (leftover / "runtime-bin" / "cairnly-runtime").write_bytes(b"elf")

    prune_old_runtime_versions()

    assert not leftover.exists()


def test_finishing_an_interrupted_delete_drops_its_registry_record(home):
    name = "26.700.0-beta.1"
    leftover = home / "versions" / f".{name}.pruning-123-456"
    (leftover / "pyapp").mkdir(parents=True)
    record = home / "registry" / "versions" / f"{name}.json"
    record.write_text("{}")

    prune_old_runtime_versions()

    assert not leftover.exists() and not record.exists()
    assert (home / "registry" / "versions" / f"{CURRENT}.json").exists()


def test_a_delete_stops_at_the_deadline_and_the_next_run_finishes_it(home):
    tree = home / "versions" / OLD[0]

    assert version_retention._delete_tree(tree, deadline=time.monotonic() - 1) is False
    assert tree.exists()  # nothing was removed past the deadline

    assert version_retention._delete_tree(tree) is True
    assert not tree.exists()


def test_a_delete_that_runs_out_of_time_is_reported_pending(home, monkeypatch):
    real_delete = version_retention._delete_tree
    monkeypatch.setattr(
        version_retention, "_delete_tree", lambda path, deadline=None: real_delete(path, 0.0)
    )
    with capture_logs() as logs:
        prune_old_runtime_versions()

    done = _completion(logs)
    assert done["pending_deletes"] == len(done["removed"]) > 0
    assert not set(done["removed"]) & _installed(home)  # gone from versions/


@pytest.mark.skipif(os.name != "nt", reason="directory junctions are a Windows feature")
def test_a_junction_inside_a_version_is_removed_without_following_it(tmp_path, home):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("not ours")
    link = home / "versions" / OLD[0] / "pyapp" / "linked"
    made = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(outside)], capture_output=True, check=False
    )
    if made.returncode != 0:
        pytest.skip(f"cannot create a junction here: {made.stderr!r}")

    prune_old_runtime_versions()

    assert OLD[0] not in _installed(home)
    assert (outside / "keep.txt").read_text() == "not ours"


def test_a_missing_versions_directory_is_not_an_error(tmp_path, monkeypatch):
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "nowhere"))

    prune_old_runtime_versions()


def test_it_is_declared_as_an_every_job_with_room_to_finish():
    if "runtime.version_pruning" not in runner_module.registered_ids():
        # A scheduler test emptied the shared registry; re-import to declare.
        importlib.reload(version_retention)
    spec = shared_module._registry["runtime.version_pruning"]

    assert spec.every is not None
    assert spec.every.period == version_retention.PRUNE_PERIOD == timedelta(days=7)
    # The time limit leaves the budgeted run room to finish its last delete.
    assert spec.timeout > version_retention.PRUNE_BUDGET


def _dead_pid() -> int:
    process = subprocess.Popen([sys.executable, "-c", "pass"])
    process.wait()
    return process.pid
