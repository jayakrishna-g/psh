"""What runtime.log_pruning may delete — and, above all, what it may not.

The job deletes files, so these tests pin its reach on a real directory
tree: only old log-shaped files, one level under ``<log root>/runtime``,
never the live instance, never anything outside the root however
``CAIRNLY_RUNTIME_LOG_DIR`` is set.
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from local_runtime.runtime.housekeeping import LOG_RETENTION_DAYS, prune_old_logs

OLD = time.time() - (LOG_RETENTION_DAYS + 5) * 24 * 60 * 60
RECENT = time.time() - 60 * 60


@pytest.fixture
def logs(tmp_path, monkeypatch) -> Path:
    """A log root at ``<tmp>/logs`` whose live instance is ``live``."""
    root = tmp_path / "logs"
    monkeypatch.setenv("CAIRNLY_LOG_DIR", str(root))
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_ID", "live")
    monkeypatch.delenv("CAIRNLY_RUNTIME_LOG_DIR", raising=False)
    return root / "runtime"


def _file(path: Path, *, mtime: float, text: str = "x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    os.utime(path, (mtime, mtime))
    return path


def test_old_logs_in_other_instances_are_deleted(logs):
    old = [
        _file(logs / "a1b2c3" / "runtime.log", mtime=OLD),
        _file(logs / "a1b2c3" / "server.log", mtime=OLD),
        _file(logs / "a1b2c3" / "runtime.log.1", mtime=OLD),
        _file(logs / "d4e5f6" / "lazy-install.ndjson.2", mtime=OLD),
    ]

    prune_old_logs()

    assert not any(path.exists() for path in old)
    # Both instance directories emptied, so both are gone; the root stays.
    assert not (logs / "a1b2c3").exists()
    assert not (logs / "d4e5f6").exists()
    assert logs.is_dir()


def test_an_instance_still_writing_logs_is_left_alone(logs):
    """Anything written in the retention window means the instance is in
    use, whoever it belongs to: another running runtime, or this one under a
    directory name this process cannot work out (a user-scoped SSH runtime).
    Its old files are not touched either. An idle ``access.log`` a live
    runtime holds open would otherwise be unlinked under it."""
    recent = _file(logs / "a1b2c3" / "runtime.log", mtime=RECENT)
    old = [
        _file(logs / "a1b2c3" / "access.log", mtime=OLD),
        _file(logs / "a1b2c3" / "runtime.log.3", mtime=OLD),
    ]

    prune_old_logs()

    assert recent.exists()
    assert all(path.exists() for path in old)


def test_any_recent_file_marks_the_instance_in_use(logs):
    """Not only log-shaped files: any sign of life keeps the directory."""
    _file(logs / "a1b2c3" / "lazy-safe-shell.json", mtime=RECENT)
    old = _file(logs / "a1b2c3" / "runtime.log", mtime=OLD)

    prune_old_logs()

    assert old.exists()


def test_the_live_instance_is_never_touched(logs):
    live_log = _file(logs / "live" / "runtime.log", mtime=OLD)

    prune_old_logs()

    assert live_log.exists()


def test_only_log_shaped_files_are_deleted(logs):
    kept = [
        _file(logs / "a1b2c3" / "lazy-safe-shell.json", mtime=OLD),
        _file(logs / "a1b2c3" / "notes.txt", mtime=OLD),
        _file(logs / "a1b2c3" / "cairnly.db", mtime=OLD),
        _file(logs / "a1b2c3" / "runtime.log.bak", mtime=OLD),
    ]
    old_log = _file(logs / "a1b2c3" / "runtime.log", mtime=OLD)

    prune_old_logs()

    assert all(path.exists() for path in kept)
    assert not old_log.exists()


def test_nested_directories_and_loose_root_files_are_left_alone(logs):
    nested = _file(logs / "a1b2c3" / "sub" / "deep.log", mtime=OLD)
    at_root = _file(logs / "stray.log", mtime=OLD)

    prune_old_logs()

    assert nested.exists()
    assert at_root.exists()


def test_an_overridden_log_dir_never_widens_the_reach(tmp_path, logs, monkeypatch):
    """The data-loss regression: with CAIRNLY_RUNTIME_LOG_DIR pointing at an
    arbitrary folder, the old code pruned that folder's *parent* recursively —
    for ``~/cairnly-logs`` that is the user's home directory."""
    home = tmp_path / "home"
    override = home / "cairnly-logs"
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(override))
    users_files = [
        _file(home / "thesis.docx", mtime=OLD),
        _file(home / "photos" / "2019.jpg", mtime=OLD),
        _file(home / "projects" / "app" / "debug.log", mtime=OLD),
        _file(override / "runtime.log", mtime=OLD),  # the live directory itself
    ]
    other_instance = _file(logs / "a1b2c3" / "runtime.log", mtime=OLD)

    prune_old_logs()

    assert all(path.exists() for path in users_files)
    # The runtime's own root is still pruned as usual.
    assert not other_instance.exists()


def test_an_override_inside_the_root_is_still_treated_as_live(logs, monkeypatch):
    live_dir = logs / "custom-live"
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(live_dir))
    live_log = _file(live_dir / "runtime.log", mtime=OLD)

    prune_old_logs()

    assert live_log.exists()


def test_symlinks_are_never_followed(tmp_path, logs):
    outside = _file(tmp_path / "elsewhere" / "important.log", mtime=OLD)
    logs.mkdir(parents=True, exist_ok=True)
    try:
        (logs / "linked-instance").symlink_to(outside.parent, target_is_directory=True)
        (logs / "a1b2c3").mkdir()
        (logs / "a1b2c3" / "runtime.log").symlink_to(outside)
    except OSError as exc:  # Windows without the symlink privilege
        pytest.skip(f"cannot create symlinks here: {exc}")

    prune_old_logs()

    assert outside.exists()


def _junction(link, target) -> None:
    """A Windows directory junction: unlike a symlink it needs no privilege,
    and ``lstat`` reports it as a plain directory."""
    if sys.platform != "win32":
        pytest.skip("directory junctions are a Windows feature")
    link.parent.mkdir(parents=True, exist_ok=True)
    made = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True, check=False
    )
    if made.returncode != 0 or not link.is_junction():
        pytest.skip(f"cannot create a junction here: {made.stderr!r}")


def test_a_junction_is_never_followed(tmp_path, logs):
    outside = _file(tmp_path / "elsewhere" / "important.log", mtime=OLD)
    _junction(logs / "linked-instance", outside.parent)

    prune_old_logs()

    assert outside.exists()
    assert (logs / "linked-instance").is_junction()  # and the junction itself is left


def test_a_log_root_that_is_a_junction_is_not_pruned(tmp_path, logs):
    outside = _file(tmp_path / "elsewhere" / "a1b2c3" / "runtime.log", mtime=OLD)
    _junction(logs, tmp_path / "elsewhere")

    prune_old_logs()

    assert outside.exists()


def test_a_missing_root_is_not_an_error(logs):
    assert not logs.exists()

    prune_old_logs()  # nothing to prune, nothing raised
