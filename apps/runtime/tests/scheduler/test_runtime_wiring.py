"""The scheduler as the runtime wires it: ``main.py``'s lifespan.

Maintenance must never cost the user their chats, so three things are pinned
on a real app: the scheduler starts and stops with the runtime, a scheduler
that cannot start leaves the runtime serving, and a scheduler that is slow to
start does not keep the runtime from serving either.
"""

from __future__ import annotations

import sqlite3
import threading
import time

from fastapi.testclient import TestClient
from local_runtime.main import create_runtime_app
from local_runtime.scheduler import constants as constants_module
from local_runtime.scheduler import scheduler, startup
from local_runtime.scheduler import shared as shared_module


def _wait_for(condition, timeout: float = 10.0) -> None:
    """The start is a background task: the runtime serves before it is done."""
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting for the scheduler"
        time.sleep(0.02)


def test_the_runtime_starts_and_stops_its_scheduler(runtime_settings):
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        assert client.get("/health").json()["ok"] is True
        _wait_for(lambda: scheduler.running)
        # In the data folder the runtime was given, nowhere else.
        assert shared_module._state_store.path == runtime_settings.resolved_data_dir / (
            constants_module.JOB_STORE_FILENAME
        )

    assert not scheduler.running


def test_the_schedulers_lines_go_to_scheduler_log_beside_runtime_log(
    runtime_settings, tmp_path, monkeypatch
):
    """The app sets the feature-log folder before the lifespan starts the
    scheduler, so its first lines already land in scheduler.log."""
    folder = tmp_path / "logs"
    folder.mkdir()
    # The launcher creates the folder; never the real one under ~/.cairnly.
    monkeypatch.setenv("CAIRNLY_RUNTIME_LOG_DIR", str(folder))
    assert runtime_settings.runtime_log_path.parent == folder
    app = create_runtime_app(runtime_settings)

    with TestClient(app):
        _wait_for(lambda: scheduler.running)

    lines = (folder / "scheduler.log").read_text(encoding="utf-8")
    assert "scheduler_configured" in lines and "scheduler_started" in lines
    assert "scheduler_stopped" in lines


def test_a_scheduler_that_cannot_start_does_not_stop_the_runtime(runtime_settings, monkeypatch):
    calls = []

    def broken(*args, **kwargs):
        calls.append(1)
        raise RuntimeError("the scheduler cannot start")

    monkeypatch.setattr(scheduler, "start", broken)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        assert client.get("/health").json()["ok"] is True
        _wait_for(lambda: calls)
        assert not scheduler.running
        assert client.get("/health").json()["ok"] is True

    assert not scheduler.running


def test_a_scheduler_slow_to_start_does_not_hold_up_the_runtime(runtime_settings, monkeypatch):
    """Awaited during startup, a state file locked for a few seconds kept the
    runtime from serving for 7 to 14 s. The start is a background task."""
    real_start = scheduler.start
    entered = threading.Event()
    gate = threading.Event()

    def slow(*args, **kwargs):
        entered.set()
        gate.wait(30)
        return real_start(*args, **kwargs)

    monkeypatch.setattr(scheduler, "start", slow)
    app = create_runtime_app(runtime_settings)

    try:
        with TestClient(app) as client:
            # Serving while the scheduler's start is still stuck.
            assert client.get("/health").json()["ok"] is True
            _wait_for(entered.is_set)
            assert not scheduler.running
            assert client.get("/health").json()["ok"] is True
            gate.set()
            _wait_for(lambda: scheduler.running)
    finally:
        gate.set()

    assert not scheduler.running


def test_stopping_the_runtime_during_a_slow_start_leaves_no_scheduler(
    runtime_settings, monkeypatch
):
    """The runtime's stop does not wait for a start that is stuck (in the
    shared thread pool it did, for as long as the start stayed stuck). The
    attempt outlives the stop on its own thread, and must undo the start it
    then completes."""
    real_start = scheduler.start
    entered = threading.Event()
    gate = threading.Event()
    finished = threading.Event()

    def slow(*args, **kwargs):
        entered.set()
        gate.wait(30)
        try:
            return real_start(*args, **kwargs)
        finally:
            finished.set()

    monkeypatch.setattr(scheduler, "start", slow)
    monkeypatch.setattr(startup, "STOP_WAIT_SECONDS", 0.05)
    app = create_runtime_app(runtime_settings)

    try:
        with TestClient(app) as client:
            assert client.get("/health").json()["ok"] is True
            _wait_for(entered.is_set)
            stopping = time.monotonic()
        stopped_in = time.monotonic() - stopping
        still_stuck = not finished.is_set()
    finally:
        gate.set()  # the runtime has stopped; the attempt now finishes

    assert still_stuck
    assert stopped_in < 15  # not the 30 s the start stays stuck for
    _wait_for(finished.is_set)
    _wait_for(lambda: not scheduler.running)


def test_a_corrupt_state_file_does_not_stop_the_runtime_or_its_scheduler(runtime_settings):
    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / constants_module.JOB_STORE_FILENAME).write_bytes(b"not a database" * 100)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        assert client.get("/health").json()["ok"] is True
        _wait_for(lambda: scheduler.running)  # the bad file was set aside and replaced

    assert (data_dir / (constants_module.JOB_STORE_FILENAME + ".corrupt")).exists()


def test_a_locked_state_file_neither_holds_up_the_runtime_nor_loses_the_scheduler(
    runtime_settings, monkeypatch
):
    """The real thing, end to end: scheduler-jobs.db locked by another
    process while the runtime starts. The runtime serves at once; the
    scheduler starts once the lock is gone."""
    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    holder = sqlite3.connect(
        data_dir / constants_module.JOB_STORE_FILENAME, isolation_level=None, check_same_thread=False
    )
    holder.execute("BEGIN EXCLUSIVE")
    monkeypatch.setattr(startup, "START_RETRY_SECONDS", 0.05)
    app = create_runtime_app(runtime_settings)

    try:
        with TestClient(app) as client:
            assert client.get("/health").json()["ok"] is True  # serving, file still locked
            assert not scheduler.running
            holder.execute("ROLLBACK")
            _wait_for(lambda: scheduler.running, timeout=30)
    finally:
        holder.close()

    assert not scheduler.running


def test_a_scheduler_that_could_not_start_is_started_later(runtime_settings, monkeypatch):
    """A state file locked for the first seconds of a runtime that lives for
    weeks: the start is tried again rather than given up on."""
    real_start = scheduler.start
    calls = []

    def locked_at_first(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("database is locked")
        return real_start(*args, **kwargs)

    monkeypatch.setattr(scheduler, "start", locked_at_first)
    monkeypatch.setattr(startup, "START_RETRY_SECONDS", 0.05)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        assert client.get("/health").json()["ok"] is True
        _wait_for(lambda: scheduler.running)
        assert len(calls) == 2

    assert not scheduler.running
