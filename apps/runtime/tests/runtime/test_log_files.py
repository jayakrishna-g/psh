"""Runtime logs kept per start, their size caps, and the access-log probe filter."""

from __future__ import annotations

import logging
import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import structlog
import uvicorn
from local_runtime.cli import runtime_logs, serving
from local_runtime.logging import configure_runtime_logging
from local_runtime.runtime.log_files import (
    LOGS_PREPARED_ENV,
    QuietProbeAccessFilter,
    StartArchiveFileHandler,
    StdioLogRotator,
    archive_pattern,
    current_log_files,
    feature_log,
    log_stamp,
    prune_archives,
    set_feature_log_folder,
    start_new_log_files,
    write_start_line,
)

CHILD = Path(__file__).with_name("_stdio_log_process.py")
_BINARY = getattr(os, "O_BINARY", 0)
_STARTED = datetime(2026, 10, 10, 3, 38, 6)


def _open_log(path: Path, *, append: bool) -> int:
    flags = os.O_WRONLY | os.O_CREAT | _BINARY | (os.O_APPEND if append else 0)
    return os.open(path, flags, 0o644)


def _archives(path: Path) -> list[str]:
    pattern = archive_pattern(path)
    return sorted(entry.name for entry in path.parent.iterdir() if pattern.match(entry.name))


def _entry(when: datetime, text: str) -> bytes:
    return f"{when:%Y-%m-%d %H:%M:%S} [info     ] {text}\n".encode()


# -- one set of files per start ---------------------------------------------------


def test_a_start_moves_the_previous_starts_files_aside_under_its_start_time(tmp_path: Path) -> None:
    runtime, server, access = (tmp_path / name for name in ("runtime.log", "server.log", "access.log"))
    runtime.write_bytes(_entry(_STARTED, "Runtime starting version=26.1009.2") + b"stderr without a time\n")
    server.write_bytes(b"2026-10-10T03:38:09-0700 INFO [uvicorn.error] Application startup complete.\n")
    access.write_bytes(b"")

    start_new_log_files([runtime, server, access])

    # One start's files share its start time; an empty file is left for reuse.
    assert sorted(entry.name for entry in tmp_path.iterdir()) == [
        "access.log",
        "runtime.2026-10-10_03-38-06.log",
        "server.2026-10-10_03-38-06.log",
    ]
    assert b"stderr without a time" in (tmp_path / "runtime.2026-10-10_03-38-06.log").read_bytes()


def test_older_backups_are_renamed_by_their_own_first_entry(tmp_path: Path) -> None:
    runtime = tmp_path / "runtime.log"
    (tmp_path / "runtime.log.1").write_bytes(_entry(datetime(2026, 9, 15, 19, 12, 0), "old"))
    (tmp_path / "access.log.1").write_bytes(b"2026-10-01T08:00:00-0700 INFO [uvicorn.access] old\n")

    start_new_log_files([runtime, tmp_path / "server.log", tmp_path / "access.log"])

    assert sorted(entry.name for entry in tmp_path.iterdir()) == [
        "access.2026-10-01_08-00-00.log",
        "runtime.2026-09-15_19-12-00.log",
    ]


def test_a_start_keeps_a_copy_when_the_log_cannot_be_renamed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Windows refuses to rename a file another process still holds open.
    log = tmp_path / "runtime.log"
    log.write_bytes(_entry(_STARTED, "held open elsewhere"))

    def refuse_rename(self: Path, target: Path) -> Path:
        raise PermissionError("in use")

    monkeypatch.setattr(Path, "rename", refuse_rename)

    start_new_log_files([log])

    assert log.read_bytes() == b""
    assert (tmp_path / "runtime.2026-10-10_03-38-06.log").read_bytes() == _entry(_STARTED, "held open elsewhere")


def test_same_second_starts_and_pruning_keep_the_newest(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    for day in range(1, 13):
        (tmp_path / f"runtime.2026-10-{day:02d}_09-00-00.log").write_bytes(b"x" * 10)
    (tmp_path / "runtime.2026-10-12_09-00-00-2.log").write_bytes(b"x" * 10)
    log.write_bytes(_entry(datetime(2026, 10, 12, 9, 0, 0), "a third start that second"))

    start_new_log_files([log])

    names = _archives(log)
    assert len(names) == 10
    assert "runtime.2026-10-12_09-00-00-3.log" in names
    assert "runtime.2026-10-04_09-00-00.log" not in names
    prune_archives(log, keep=10, budget_bytes=1)
    assert _archives(log) == ["runtime.2026-10-12_09-00-00-3.log"]


def test_the_cli_begins_a_start_once_and_opens_runtime_log_with_a_start_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "runtime.log").write_bytes(_entry(_STARTED, "previous start"))
    settings = SimpleNamespace(runtime_log_path=logs / "runtime.log", scope_user_id="user-1")

    runtime_logs._prepare_runtime_log_files(settings)

    assert (logs / "runtime.2026-10-10_03-38-06.log").read_bytes() == _entry(_STARTED, "previous start")
    first_line = (logs / "runtime.log").read_text(encoding="utf-8").splitlines()[0]
    assert " [info     ] Runtime starting " in first_line
    assert "scope=user-1" in first_line and f"launcher_pid={os.getpid()}" in first_line
    assert LOGS_PREPARED_ENV == "CAIRNLY_RUNTIME_LOGS_PREPARED"


def test_a_start_moves_feature_logs_aside_with_the_runtimes_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "runtime.log").write_bytes(_entry(_STARTED, "previous start"))
    (logs / "mcp.log").write_bytes(_entry(_STARTED, "connected"))
    (logs / "mcp.2026-10-09_09-00-00.log").write_bytes(_entry(_STARTED, "older start"))
    (logs / "setup.ndjson").write_text("{}\n", encoding="utf-8")
    assert [path.name for path in current_log_files(logs)] == ["mcp.log", "runtime.log"]
    settings = SimpleNamespace(runtime_log_path=logs / "runtime.log", scope_user_id=None)

    runtime_logs._prepare_runtime_log_files(settings)

    assert not (logs / "mcp.log").exists()
    assert (logs / "mcp.2026-10-10_03-38-06.log").read_bytes() == _entry(_STARTED, "connected")
    assert (logs / "setup.ndjson").exists(), "only .log files are kept per start"


@pytest.fixture
def feature_logs(tmp_path: Path):
    # The runtime's structlog chain, as create_runtime_app sets it up.
    configure_runtime_logging()
    set_feature_log_folder(tmp_path)
    yield tmp_path
    set_feature_log_folder(None)
    structlog.contextvars.clear_contextvars()


_LINE = r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[(\w+)\s*\] "


def test_a_feature_log_writes_its_own_file_in_the_runtime_layout(
    feature_logs: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    log = feature_log("mcp-pool")
    assert not (feature_logs / "mcp-pool.log").exists(), "created on the first line"

    log.info("connected", server="fs")
    log.debug("every level runtime.log takes")
    log.warning("slow start", seconds=3)

    lines = (feature_logs / "mcp-pool.log").read_text(encoding="utf-8").splitlines()
    assert [re.match(_LINE, line).group(1) for line in lines] == ["info", "debug", "warning"]
    assert re.search(r"\] connected\s+server=fs$", lines[0])
    assert "log_file" not in lines[0]
    assert capsys.readouterr().out == "", "nothing reaches runtime.log"


def test_binding_log_file_routes_to_the_same_file(
    feature_logs: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    structlog.get_logger(__name__).bind(log_file="mcp-pool").info("bound")
    structlog.contextvars.bind_contextvars(log_file="mcp-pool")
    structlog.get_logger(__name__).info("from context")
    structlog.contextvars.clear_contextvars()
    structlog.get_logger(__name__).info("back in runtime.log")

    lines = (feature_logs / "mcp-pool.log").read_text(encoding="utf-8").splitlines()
    assert [line.split("] ", 1)[1].strip() for line in lines] == ["bound", "from context"]
    assert "back in runtime.log" in capsys.readouterr().out


def test_a_bad_log_file_name_stays_in_runtime_log(
    feature_logs: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    structlog.get_logger(__name__).bind(log_file="../mcp").info("kept")
    structlog.get_logger(__name__).bind(log_file="runtime").info("also kept")

    out = capsys.readouterr().out
    assert "kept" in out and "log_file=../mcp" in out and "log_file=runtime" in out
    assert [path.name for path in feature_logs.iterdir()] == []


@pytest.mark.parametrize("name", ["", "MCP", "mcp_pool", "a/b", "-mcp", "runtime", "server", "access", "x" * 41])
def test_a_feature_log_needs_a_plain_name(name: str) -> None:
    with pytest.raises(ValueError):
        feature_log(name)


def test_before_the_app_sets_the_folder_feature_lines_go_to_runtime_log(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    configure_runtime_logging()
    set_feature_log_folder(None)
    feature_log("mcp").info("connected")
    assert "connected" in capsys.readouterr().out
    assert list(tmp_path.iterdir()) == []


def test_start_line_is_skipped_quietly_when_the_folder_is_gone(tmp_path: Path) -> None:
    write_start_line(tmp_path / "missing" / "runtime.log", version="1")


# -- size caps while the daemon runs ----------------------------------------------


@pytest.mark.parametrize("append", [True, False], ids=["append", "positional"])
def test_rotator_empties_the_log_in_place(tmp_path: Path, append: bool) -> None:
    # POSIX launchers open runtime.log O_APPEND; Windows std handles are not
    # append-only, so the rotator must also rewind them.
    log = tmp_path / "runtime.log"
    log.write_bytes(_entry(_STARTED, "start"))
    fd = _open_log(log, append=append)
    try:
        if not append:
            os.lseek(fd, 0, os.SEEK_END)
        rotator = StdioLogRotator(log, [fd], max_bytes=100)
        os.write(fd, b"a" * 150)

        assert rotator.rotate_if_needed() is True
        os.write(fd, b"after\n")
    finally:
        os.close(fd)

    # The full part is named by when it began: this start.
    assert (tmp_path / "runtime.2026-10-10_03-38-06.log").read_bytes() == _entry(_STARTED, "start") + b"a" * 150
    # The same file was truncated, not replaced, and no zero-filled gap.
    assert log.read_bytes() == b"after\n"


def test_rotator_waits_for_the_cap(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    fd = _open_log(log, append=True)
    try:
        os.write(fd, b"a" * 99)
        assert StdioLogRotator(log, [fd], max_bytes=100).rotate_if_needed() is False
    finally:
        os.close(fd)

    assert log.read_bytes() == b"a" * 99
    assert _archives(log) == []


def test_rotator_keeps_the_newest_parts(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    fd = _open_log(log, append=True)
    try:
        rotator = StdioLogRotator(log, [fd], max_bytes=10, keep=2)
        for index in range(4):
            os.write(fd, f"round {index} ".encode() * 2)
            assert rotator.rotate_if_needed() is True
    finally:
        os.close(fd)

    contents = sorted((tmp_path / name).read_bytes() for name in _archives(log))
    assert contents == [b"round 2 round 2 ", b"round 3 round 3 "]


def test_rotator_thread_checks_periodically(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    fd = _open_log(log, append=True)
    rotator = StdioLogRotator(log, [fd], max_bytes=10, interval_seconds=0.01)
    try:
        rotator.start()
        os.write(fd, b"a" * 20)
        deadline = time.monotonic() + 5
        while not _archives(log):
            assert time.monotonic() < deadline, "the rotator thread never rotated"
            time.sleep(0.01)
    finally:
        rotator.stop()
        os.close(fd)

    assert (tmp_path / _archives(log)[0]).read_bytes() == b"a" * 20
    assert log.read_bytes() == b""


@pytest.mark.skipif(sys.platform == "win32", reason="Windows cannot rename an open file")
def test_rotator_leaves_a_log_renamed_away_alone(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    moved = tmp_path / "moved.log"
    fd = _open_log(log, append=True)
    try:
        os.write(fd, b"a" * 150)
        log.rename(moved)
        log.write_bytes(b"someone else's file")

        assert StdioLogRotator(log, [fd], max_bytes=100).rotate_if_needed() is False
    finally:
        os.close(fd)

    assert moved.read_bytes() == b"a" * 150
    assert log.read_bytes() == b"someone else's file"
    assert _archives(log) == []


def test_rotator_only_applies_to_stdio_redirected_into_the_log(tmp_path: Path) -> None:
    log = tmp_path / "runtime.log"
    log.touch()
    other_fd = _open_log(tmp_path / "terminal.log", append=True)
    log_fd = _open_log(log, append=True)
    try:
        assert StdioLogRotator.for_redirected_stdio(log, fds=(other_fd,)) is None
        assert StdioLogRotator.for_redirected_stdio(tmp_path / "missing.log", fds=(log_fd,)) is None

        rotator = StdioLogRotator.for_redirected_stdio(log, fds=(other_fd, log_fd), max_bytes=10)
        assert rotator is not None
        os.write(log_fd, b"a" * 20)
        assert rotator.rotate_if_needed() is True
    finally:
        os.close(other_fd)
        os.close(log_fd)

    assert (tmp_path / _archives(log)[0]).read_bytes() == b"a" * 20


def test_rotator_caps_a_log_shared_with_child_processes(tmp_path: Path) -> None:
    """Launcher-style redirect, with a long-lived child writing the same file."""
    log = tmp_path / "runtime.log"
    with log.open("ab") as output:  # as _launch_runtime and the Windows launcher do
        result = subprocess.run(
            [sys.executable, str(CHILD), str(log)],
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=output,
            timeout=60,
            check=False,
        )
    assert result.returncode == 0, log.read_text(errors="replace")

    current = log.read_bytes()
    parts = [(tmp_path / name).read_bytes() for name in _archives(log)]
    assert len(parts) == 2
    for content in (current, *parts):
        assert b"\x00" not in content
    assert any(b"round2" in part and b"mcp during2" in part for part in parts)
    assert any(b"round1" in part and b"mcp during1" in part for part in parts)
    # The child kept writing after the rotations, into the emptied file.
    assert b"mcp after" in current and b"tail" in current
    assert b"round" not in current
    assert len(current) < 4096


def test_server_and_access_logs_move_aside_when_full(tmp_path: Path) -> None:
    log = tmp_path / "server.log"
    log.write_bytes(b"2026-10-10T03:38:06-0700 INFO [uvicorn.error] started\n")
    handler = StartArchiveFileHandler(str(log), maxBytes=200, encoding="utf-8", keep=10)
    handler.setFormatter(logging.Formatter("%(message)s"))
    try:
        for index in range(6):
            handler.emit(logging.LogRecord("uvicorn.error", logging.INFO, __file__, 0, "line %d " + "x" * 60, (index,), None))
    finally:
        handler.close()

    names = _archives(log)
    assert names[0] == "server.2026-10-10_03-38-06.log"
    assert len(names) >= 2
    assert log.stat().st_size <= 200
    assert log_stamp(_STARTED.timestamp()) == "2026-10-10_03-38-06"


# -- access log -------------------------------------------------------------------


def _access_record(path: str, status: int) -> logging.LogRecord:
    return logging.LogRecord(
        "uvicorn.access", logging.INFO, __file__, 0,
        '%s - "%s %s HTTP/%s" %d', ("127.0.0.1:50000", "GET", path, "1.1", status), None,
    )


@pytest.mark.parametrize(
    ("path", "status", "kept"),
    [
        ("/health", 200, False),
        ("/ready", 200, False),
        ("/ready?verbose=1", 200, False),
        ("/health", 503, True),
        ("/ready", 500, True),
        ("/api/health", 200, True),
        ("/api/runtime/activity", 200, True),
    ],
)
def test_quiet_probe_filter(path: str, status: int, kept: bool) -> None:
    assert QuietProbeAccessFilter().filter(_access_record(path, status)) is kept


def test_quiet_probe_filter_keeps_other_access_records() -> None:
    websocket = logging.LogRecord(
        "uvicorn.access", logging.INFO, __file__, 0,
        '%s - "WebSocket %s" [accepted]', ("127.0.0.1:50000", "/health"), None,
    )
    assert QuietProbeAccessFilter().filter(websocket) is True


@pytest.fixture
def _restore_uvicorn_loggers():
    names = ("uvicorn", "uvicorn.error", "uvicorn.access")
    saved = {
        name: (list(logging.getLogger(name).handlers), logging.getLogger(name).level, logging.getLogger(name).propagate)
        for name in names
    }
    yield
    for name, (handlers, level, propagate) in saved.items():
        current = logging.getLogger(name)
        for handler in current.handlers:
            if handler not in handlers:
                handler.close()
        current.handlers = handlers
        current.setLevel(level)
        current.propagate = propagate


@pytest.mark.usefixtures("_restore_uvicorn_loggers")
def test_access_log_drops_successful_probes_from_uvicorn(tmp_path: Path) -> None:
    async def app(scope, receive, send):
        status = 503 if scope["query_string"] == b"down" else 200
        await send({"type": "http.response.start", "status": status, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    settings = SimpleNamespace(runtime_log_path=tmp_path / "runtime.log")
    config = uvicorn.Config(
        app,
        lifespan="off",
        log_level=None,
        log_config=runtime_logs._uvicorn_log_config(settings),
        access_log=True,
    )
    server = uvicorn.Server(config)
    sock = serving._bind_listen_socket("127.0.0.1", 0)
    port = sock.getsockname()[1]
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started:
            assert time.monotonic() < deadline, "uvicorn did not start"
            time.sleep(0.02)
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
            for path in ("/health", "/ready", "/health?down", "/api/runtime/activity"):
                client.get(path)
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        sock.close()

    lines = (tmp_path / "access.log").read_text(encoding="utf-8").splitlines()
    requests = [line.split('"')[1] + " " + line.rsplit(" ", 1)[1] for line in lines]
    assert requests == [
        "GET /health?down HTTP/1.1 503",
        "GET /api/runtime/activity HTTP/1.1 200",
    ]
