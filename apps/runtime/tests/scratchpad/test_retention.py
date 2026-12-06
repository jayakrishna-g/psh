"""What scratchpad.pruning may delete, and above all what it may not.

The job removes the harness's terminal-output logs from a Chat's Scratchpad
work directory. Those logs are the only copy of a command's full output, and
their paths are quoted back to the model ("Full output saved to: …") inside
tool results that live in the Chat transcript for good. So a log is removable
only when all three hold: the Chat itself has gone quiet, the log file has
gone quiet, and no agent is loaded for that Chat.

Everything else in ``work/`` is the agent's own output — a PDF it wrote, a
screenshot it took, a script it saved — and is never a candidate.
"""

from __future__ import annotations

import importlib
import os
import time
from datetime import timedelta
from pathlib import Path

import pytest
from local_runtime.scheduler import runner as runner_module
from local_runtime.scheduler import shared as shared_module
from local_runtime.scratchpad import retention
from local_runtime.scratchpad.retention import prune_chat_work_logs
from structlog.testing import capture_logs

DAY = 24 * 60 * 60
WORKSPACE = "ws_0123456789ab"


class _Agents:
    def __init__(self, chat_ids: list[str]) -> None:
        self._chat_ids = chat_ids

    def active_chat_ids(self) -> list[str]:
        return list(self._chat_ids)


class _Manager:
    """Only what the job asks of the session manager."""

    def __init__(self, loaded: list[str] | None = None) -> None:
        self.chat_agents = _Agents(loaded or [])


@pytest.fixture(autouse=True)
def data_root(tmp_path, monkeypatch) -> Path:
    """Point the job at a throwaway data directory, never the real one."""
    monkeypatch.setattr(retention, "_data_root", lambda: tmp_path)
    return tmp_path


def _age(path: Path, days: float) -> None:
    when = time.time() - days * DAY
    os.utime(path, (when, when))


def _chat(
    root: Path,
    chat_id: str,
    *,
    idle_days: float,
    transcript: bool = True,
) -> Path:
    """One Chat directory with a Scratchpad work dir, last touched days ago."""
    chat = root / "workspaces" / WORKSPACE / "chats" / chat_id
    work = chat / "scratchpad" / "work"
    work.mkdir(parents=True)
    if transcript:
        for name in ("meta.json", "segment-000.jsonl"):
            (chat / name).write_text("{}", encoding="utf-8")
            _age(chat / name, idle_days)
    return work


def _log(work: Path, name: str, *, age_days: float, size: int = 32) -> Path:
    path = work / name
    path.write_bytes(b"x" * size)
    _age(path, age_days)
    return path


def _run(root: Path, loaded: list[str] | None = None) -> None:
    # ``root`` is the autouse fixture's directory; the job reads it through the
    # patched ``_data_root`` seam.
    assert root.exists()
    prune_chat_work_logs(manager=_Manager(loaded))


def test_cold_chat_loses_its_old_work_logs(tmp_path) -> None:
    work = _chat(tmp_path, "chat_cold", idle_days=40)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path)
    assert not log.exists()


def test_live_chat_keeps_its_old_work_logs(tmp_path) -> None:
    # The transcript still quotes this log's path, and the user is still in
    # this conversation: its age alone must not make it removable.
    work = _chat(tmp_path, "chat_live", idle_days=1)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path)
    assert log.exists()


def test_cold_chat_keeps_a_fresh_log(tmp_path) -> None:
    # A background shell can still be appending inside a quiet Chat.
    work = _chat(tmp_path, "chat_cold", idle_days=40)
    log = _log(work, "terminal-output-bg_1-deadbeef.log", age_days=0)
    _run(tmp_path)
    assert log.exists()


def test_loaded_agent_protects_its_chat(tmp_path) -> None:
    work = _chat(tmp_path, "chat_loaded", idle_days=40)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path, loaded=["chat_loaded"])
    assert log.exists()


def test_only_terminal_output_logs_are_deleted(tmp_path) -> None:
    work = _chat(tmp_path, "chat_cold", idle_days=40)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    kept = [
        _log(work, "book.pdf", age_days=40),
        _log(work, "verify_crop.png", age_days=40),
        _log(work, "cairnly-doctor.ps1", age_days=40),
        _log(work, "agent-notes.log", age_days=40),
        _log(work, "terminal-output-exec_abc123.log.bak", age_days=40),
    ]
    _run(tmp_path)
    assert not log.exists()
    assert all(path.exists() for path in kept)


def test_nested_directories_are_not_walked(tmp_path) -> None:
    work = _chat(tmp_path, "chat_cold", idle_days=40)
    nested = work / "build"
    nested.mkdir()
    log = _log(nested, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path)
    assert log.exists()


def test_a_link_in_place_of_the_work_dir_is_skipped(tmp_path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    log = _log(elsewhere, "terminal-output-exec_abc123.log", age_days=40)
    chat = tmp_path / "workspaces" / WORKSPACE / "chats" / "chat_cold"
    (chat / "scratchpad").mkdir(parents=True)
    for name in ("meta.json", "segment-000.jsonl"):
        (chat / name).write_text("{}", encoding="utf-8")
        _age(chat / name, 40)
    try:
        (chat / "scratchpad" / "work").symlink_to(elsewhere, target_is_directory=True)
    except OSError as exc:  # pragma: no cover - needs privilege on Windows
        pytest.skip(f"cannot create a directory link here: {exc}")
    _run(tmp_path)
    assert log.exists()


def test_chat_without_a_transcript_falls_back_to_its_own_files(tmp_path) -> None:
    # A Chat prepared but never saved: no meta.json, no segments. Its files
    # are all that say how old it is.
    work = _chat(tmp_path, "chat_skeleton", idle_days=40, transcript=False)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path)
    assert not log.exists()


def test_a_spent_budget_leaves_the_rest_for_the_next_run(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(retention, "PRUNE_BUDGET", timedelta(0))
    work = _chat(tmp_path, "chat_cold", idle_days=40)
    log = _log(work, "terminal-output-exec_abc123.log", age_days=40)
    _run(tmp_path)
    assert log.exists()


def test_a_data_root_without_workspaces_is_tolerated(tmp_path) -> None:
    with capture_logs() as logs:
        _run(tmp_path)  # must not raise

    assert [entry["reason"] for entry in logs if entry["event"] == "work_log_prune_disabled"] == [
        "no_workspaces_folder"
    ]


def test_a_run_with_nothing_to_delete_still_says_so(tmp_path) -> None:
    work = _chat(tmp_path, "chat_live", idle_days=1)
    _log(work, "terminal-output-exec_abc123.log", age_days=1)

    with capture_logs() as logs:
        _run(tmp_path)

    done = [entry for entry in logs if entry["event"] == "work_log_prune_complete"]
    assert [(entry["removed_files"], entry["left_for_next_run"]) for entry in done] == [(0, 0)]


def test_it_is_declared_as_an_every_job_with_room_to_finish() -> None:
    if "scratchpad.pruning" not in runner_module.registered_ids():
        # A scheduler test emptied the shared registry; re-import to declare.
        importlib.reload(retention)
    spec = shared_module._registry["scratchpad.pruning"]

    assert spec.every is not None
    assert spec.every.period == retention.PRUNE_PERIOD
    # The time limit leaves the budgeted run room to finish its last delete.
    assert spec.timeout > retention.PRUNE_BUDGET
