"""runtime.db_maintenance: cairnly.db's weekly upkeep.

The job must shrink a grown write-ahead log, change no rows, wait while a
chat starts, runs or saves a turn, and come back within the hour, not next
week, when another connection is in the way. These run it on a real SQLite file, the last ones
through the scheduler itself, the way the runtime fires it.
"""

from __future__ import annotations

import importlib
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.event_bus.providers import get_runtime_settings, get_session_manager
from local_runtime.runtime import housekeeping
from local_runtime.runtime.housekeeping import (
    DB_MAINTENANCE_PERIOD,
    CheckpointBusyError,
    maintain_main_database,
    no_turn_running,
)
from local_runtime.scheduler import runner as runner_module
from local_runtime.scheduler import shared as shared_module
from local_runtime.scheduler.app_scheduler import AppScheduler
from local_runtime.scheduler.runner import run_if_due

JOB_ID = "runtime.db_maintenance"


class _Agent:
    def __init__(self, state: ChatLifecycleState) -> None:
        self.state = state


class _Agents:
    """The session manager's chat-agent registry: ids, and each agent's state."""

    def __init__(self, states: tuple[ChatLifecycleState, ...]) -> None:
        self._agents = {f"chat-{i}": _Agent(state) for i, state in enumerate(states)}

    def active_chat_ids(self) -> list[str]:
        return list(self._agents)

    def get(self, chat_id: str) -> _Agent | None:
        return self._agents.get(chat_id)


class _Manager:
    def __init__(self, *states: ChatLifecycleState, streaming: bool = False) -> None:
        if streaming:
            states = (*states, ChatLifecycleState.STREAMING)
        self.chat_agents = _Agents(states)


@pytest.fixture
def db(tmp_path):
    """A WAL-mode ``cairnly.db`` with a grown log, and the runtime's own open
    connection: while one is open SQLite keeps the log file, as it does for
    the running runtime."""
    path = tmp_path / "cairnly.db"
    runtime_conn = sqlite3.connect(path, isolation_level=None)
    runtime_conn.execute("PRAGMA journal_mode=WAL")
    runtime_conn.execute("PRAGMA wal_autocheckpoint=0")  # let the log grow
    runtime_conn.execute("CREATE TABLE chat (id INTEGER PRIMARY KEY, body TEXT)")
    for i in range(500):
        runtime_conn.execute("INSERT INTO chat (body) VALUES (?)", ("x" * 500 + str(i),))
    yield path
    runtime_conn.close()


def _wal(path: Path) -> Path:
    return path.with_name(path.name + "-wal")


def _rows(path: Path) -> int:
    with closing(sqlite3.connect(path)) as conn:
        return conn.execute("SELECT count(*) FROM chat").fetchone()[0]


def test_the_write_ahead_log_is_truncated_and_no_rows_change(db):
    assert _wal(db).stat().st_size > 100_000

    maintain_main_database(settings=SimpleNamespace(db_path=db))

    assert _wal(db).stat().st_size == 0
    assert _rows(db) == 500


def test_a_reader_holding_the_log_raises_so_the_job_retries(db, monkeypatch):
    monkeypatch.setattr(housekeeping, "DB_BUSY_TIMEOUT_MS", 50)
    with closing(sqlite3.connect(db, isolation_level=None)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM chat").fetchone()  # holds a snapshot

        with pytest.raises(CheckpointBusyError):
            maintain_main_database(settings=SimpleNamespace(db_path=db))

    assert _rows(db) == 500


def test_a_writer_mid_transaction_fails_the_run_so_the_job_retries(db, monkeypatch):
    """A chat saving when the job runs: PRAGMA optimize or the checkpoint
    finds the database locked. Either way the run fails, nothing changes, and
    the scheduler retries it like any failure."""
    monkeypatch.setattr(housekeeping, "DB_BUSY_TIMEOUT_MS", 50)
    with closing(sqlite3.connect(db, isolation_level=None)) as writer:
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("INSERT INTO chat (body) VALUES ('in flight')")

        with pytest.raises((sqlite3.OperationalError, CheckpointBusyError)):
            maintain_main_database(settings=SimpleNamespace(db_path=db))

        writer.execute("ROLLBACK")

    assert _rows(db) == 500


def test_the_busy_timeout_stays_short():
    """While the checkpoint waits for a reader SQLite holds back every new
    write, a chat's save included, for as long as this timeout."""
    assert housekeeping.DB_BUSY_TIMEOUT_MS <= 1000


def test_a_missing_database_is_not_an_error(tmp_path):
    maintain_main_database(settings=SimpleNamespace(db_path=tmp_path / "cairnly.db"))

    assert not (tmp_path / "cairnly.db").exists()


def test_it_waits_while_a_chat_is_streaming():
    assert no_turn_running(manager=_Manager(streaming=False)) is True
    assert no_turn_running(manager=_Manager(streaming=True)) is False


@pytest.mark.parametrize(
    "state",
    [ChatLifecycleState.PREPARING, ChatLifecycleState.STREAMING, ChatLifecycleState.PERSISTING],
)
def test_it_waits_while_a_chat_starts_runs_or_saves_a_turn(state):
    """Saving counts: it is the write right after a turn ends."""
    assert no_turn_running(manager=_Manager(ChatLifecycleState.IDLE, state)) is False


@pytest.mark.parametrize(
    "state",
    [
        ChatLifecycleState.IDLE,
        ChatLifecycleState.WAITING_FOR_APPROVAL,
        ChatLifecycleState.SUSPENDED,
        ChatLifecycleState.STOPPED,
        ChatLifecycleState.ERROR,
    ],
)
def test_a_chat_that_writes_nothing_does_not_hold_the_job_back(state):
    """Idle, parked for an approval (possibly for hours), suspended or ended."""
    assert no_turn_running(manager=_Manager(state)) is True


# ── through the scheduler ────────────────────────────────────────────────


@pytest.fixture
def scheduler_state(tmp_path):
    """A configured (not started) scheduler holding the real declaration,
    with module state restored afterwards."""
    if JOB_ID not in runner_module.registered_ids():
        # A scheduler test emptied the shared registry; re-import to declare.
        importlib.reload(housekeeping)
    saved = (shared_module._state_store, shared_module._dependency_overrides, shared_module._metrics, shared_module._active)
    shared_module._running.clear()
    shared_module._active = None
    overrides: dict = {}
    AppScheduler().configure(data_dir=tmp_path / "scheduler", dependency_overrides=overrides)
    yield overrides
    shared_module._state_store, shared_module._dependency_overrides, shared_module._metrics, shared_module._active = saved
    shared_module._running.clear()


def _state():
    return shared_module._state_store.get(JOB_ID)


def test_it_is_declared_weekly_and_waits_for_a_quiet_moment():
    if JOB_ID not in runner_module.registered_ids():
        importlib.reload(housekeeping)
    spec = shared_module._registry[JOB_ID]

    assert spec.every is not None
    assert spec.every.period == DB_MAINTENANCE_PERIOD == timedelta(days=7)
    assert spec.every.when is housekeeping.no_turn_running
    assert "turn_finished" in spec.every.wake_on


async def test_the_scheduler_runs_it_with_the_runtime_services(db, scheduler_state):
    scheduler_state[get_runtime_settings] = lambda: SimpleNamespace(db_path=db)
    scheduler_state[get_session_manager] = lambda: _Manager()

    await run_if_due(JOB_ID)

    assert _wal(db).stat().st_size == 0
    assert _state().last_status == "succeeded"


async def test_the_scheduler_skips_it_while_a_chat_streams(db, scheduler_state):
    scheduler_state[get_runtime_settings] = lambda: SimpleNamespace(db_path=db)
    scheduler_state[get_session_manager] = lambda: _Manager(streaming=True)
    before = _wal(db).stat().st_size

    await run_if_due(JOB_ID)

    assert _wal(db).stat().st_size == before
    assert _state() is None


async def test_a_busy_checkpoint_comes_back_within_the_hour(db, scheduler_state, monkeypatch):
    monkeypatch.setattr(housekeeping, "DB_BUSY_TIMEOUT_MS", 50)
    scheduler_state[get_runtime_settings] = lambda: SimpleNamespace(db_path=db)
    scheduler_state[get_session_manager] = lambda: _Manager()

    with closing(sqlite3.connect(db, isolation_level=None)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM chat").fetchone()
        # Recorded first, then re-raised for APScheduler to log.
        with pytest.raises(CheckpointBusyError):
            await run_if_due(JOB_ID)

    state = _state()
    assert state.last_status == "failed"
    assert "CheckpointBusyError" in (state.last_error or "")
    assert state.retry_at - datetime.now(UTC) <= timedelta(hours=1)
