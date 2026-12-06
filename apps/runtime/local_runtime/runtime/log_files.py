"""The daemon's log files: one set per start.

Every start of the runtime begins a fresh ``runtime.log``, ``server.log`` and
``access.log`` in its instance's log folder. What the previous start wrote
moves aside as ``<name>.<started>.log`` (``runtime.2026-10-10_03-38-06.log``),
named by the local time that start began, the way the desktop app keeps
``main.<started>.log``. The three files of one start share that time. A start
that logs more than ``MAX_LOG_BYTES`` to one file continues in a fresh one; the
full file moves aside the same way, named by when it began. Each kind keeps
its newest ``KEPT_ARCHIVES`` files within a size budget.

``runtime.log`` is not owned by a logging handler. Launchers point the
daemon's stdout/stderr at it, so import crashes, warnings, structlog lines and
the stderr of stdio MCP servers (which inherit fd 2) all land there. Those
inherited handles are why the file cannot be renamed while the daemon runs:
on Windows any holder (an MCP child, a PyApp parent) makes the rename fail,
and on POSIX the holders would keep writing into the renamed file.
``StdioLogRotator`` instead copies the file aside and truncates it in place,
as logrotate's ``copytruncate`` does. Lines written after the copy reaches
the end and before the truncate are lost; that window is brief and opens once
per ``MAX_LOG_BYTES``.

``server.log`` and ``access.log`` are owned by uvicorn's handlers, which are
``StartArchiveFileHandler``s.

A start begins its files exactly once: in the process that opens
``runtime.log`` for the daemon's output. A launcher that does so tells the
``serve`` it starts through ``LOGS_PREPARED_ENV``.

A feature that logs enough to drown runtime.log gets a file of its own. Any
structlog event bound with ``log_file="mcp"`` (``logger.bind(...)``,
``bind_contextvars(...)``, or ``feature_log("mcp")``, which binds it after
checking the name) is written to ``mcp.log`` beside runtime.log instead, in
the same line layout, capped and kept per start like the others: the
runtime's structlog chain ends in ``FeatureLogRouter``. Settings → Logs in the
desktop app lists every ``<name>.log`` in the folder, so the file shows up
there with no desktop change.
"""

from __future__ import annotations

import logging
import logging.handlers
import os
import re
import shutil
import threading
import time
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path
from typing import TypeGuard

import structlog
from structlog.typing import EventDict, FilteringBoundLogger, Processor, WrappedLogger

logger = structlog.get_logger(__name__)

MAX_LOG_BYTES = 10 * 1024 * 1024
KEPT_ARCHIVES = 10
_ARCHIVE_BUDGET_BYTES = {
    "runtime": 50 * 1024 * 1024,
    "server": 20 * 1024 * 1024,
    "access": 20 * 1024 * 1024,
}
_DEFAULT_ARCHIVE_BUDGET_BYTES = 20 * 1024 * 1024
_ROTATION_CHECK_SECONDS = 5.0

#: Set by a launcher that already began this start's log files.
LOGS_PREPARED_ENV = "CAIRNLY_RUNTIME_LOGS_PREPARED"
#: The first line of every start's runtime.log.
START_LINE_EVENT = "Runtime starting"

# Paths the desktop polls every few seconds; a 200 from them says nothing.
_QUIET_PROBE_PATHS = frozenset({"/health", "/ready"})
# structlog's "2026-10-10 03:38:06 [info ..." and uvicorn's "2026-10-10T03:38:06-0700 INFO ...".
_FIRST_ENTRY_TIME = re.compile(rb"^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})")
_ANY_ARCHIVE = re.compile(r"\.\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\.log$")
_FEATURE_LOG_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
_RUNTIME_LOG_NAMES = frozenset({"runtime", "server", "access"})
_STAMP_FORMAT = "%Y-%m-%d_%H-%M-%S"


def log_stamp(seconds: float) -> str:
    """``2026-10-10_03-38-06`` in local time, like the log lines. Safe in file names everywhere."""
    return datetime.fromtimestamp(seconds).strftime(_STAMP_FORMAT)


def _stem(path: Path) -> str:
    return path.name[: -len(".log")] if path.name.endswith(".log") else path.name


def archive_pattern(path: Path) -> re.Pattern[str]:
    """Names the archives of ``path`` take: ``<stem>.<stamp>.log`` and ``<stem>.<stamp>-<n>.log``."""
    return re.compile(
        rf"^{re.escape(_stem(path))}\.(\d{{4}}-\d{{2}}-\d{{2}}_\d{{2}}-\d{{2}}-\d{{2}})(?:-(\d+))?\.log$"
    )


def archive_path(path: Path, stamp: str) -> Path:
    """``<stem>.<stamp>.log`` beside ``path``, or ``-2``, ``-3``… above any archive of that second.

    Numbering past the highest existing one, not into a gap pruning left,
    keeps the names in the order the files were written.
    """
    pattern = archive_pattern(path)
    try:
        taken = [
            int(match.group(2) or 1)
            for entry in path.parent.iterdir()
            if (match := pattern.match(entry.name)) and match.group(1) == stamp
        ]
    except OSError:
        taken = []
    number = max(taken, default=0) + 1
    return path.with_name(f"{_stem(path)}.{stamp}{'' if number == 1 else f'-{number}'}.log")


def _legacy_backups(path: Path) -> list[Path]:
    """``runtime.log.1``… from before logs were kept per start."""
    try:
        return [
            entry
            for entry in path.parent.iterdir()
            if entry.name.startswith(f"{path.name}.") and entry.name[len(path.name) + 1 :].isdigit()
        ]
    except OSError:
        return []


def first_entry_time(path: Path) -> float | None:
    """When a log file's first entry was written, from its timestamp; None without one."""
    try:
        with path.open("rb") as log_file:
            match = _FIRST_ENTRY_TIME.match(log_file.read(64))
    except OSError:
        return None
    if not match:
        return None
    try:
        year, month, day, hour, minute, second = (int(part) for part in match.groups())
        return datetime(year, month, day, hour, minute, second).timestamp()
    except ValueError:
        return None


def _started_at(path: Path) -> float:
    """When ``path``'s content began: its first entry, else the file's creation or last change."""
    started = first_entry_time(path)
    if started is not None:
        return started
    info = path.stat()
    return float(getattr(info, "st_birthtime", 0) or info.st_mtime)


def _move_aside(path: Path, target: Path) -> None:
    """Rename ``path`` to ``target``; if it is held open (Windows), copy it and empty it instead."""
    try:
        path.rename(target)
        return
    except OSError:
        pass
    try:
        _copy(path, target)
    except OSError:
        return
    try:
        with path.open("r+b") as log_file:
            log_file.truncate(0)
    except OSError:
        pass


def _copy(source: Path, target: Path) -> None:
    # open() rather than shutil.copyfile: on Windows the copy must share write
    # access with the handles still writing the file.
    with source.open("rb") as reader, target.open("wb") as writer:
        shutil.copyfileobj(reader, writer)


def prune_archives(path: Path, *, keep: int = KEPT_ARCHIVES, budget_bytes: int | None = None) -> None:
    """Keep the newest archives of ``path`` within the count and size budgets; the newest always stays."""
    budget = budget_bytes if budget_bytes is not None else _ARCHIVE_BUDGET_BYTES.get(
        _stem(path), _DEFAULT_ARCHIVE_BUDGET_BYTES
    )
    pattern = archive_pattern(path)
    try:
        matches = [(entry, pattern.match(entry.name)) for entry in path.parent.iterdir()]
    except OSError:
        return
    archives = sorted(
        ((entry, match) for entry, match in matches if match),
        key=lambda item: (item[1].group(1), int(item[1].group(2) or 1)),
        reverse=True,
    )
    total = 0
    for index, (entry, _match) in enumerate(archives):
        try:
            total += entry.stat().st_size
        except OSError:
            continue
        if index == 0 or (index < keep and total <= budget):
            continue
        try:
            entry.unlink()
        except OSError:
            pass


def start_new_log_files(paths: Sequence[Path]) -> None:
    """Begin a start: move what the previous start wrote aside, then prune.

    ``paths[0]`` is ``runtime.log``; the time the previous start began, read
    from it, names the archives of all ``paths``, so one start's files share
    it. Files from before logs were kept per start (``runtime.log.1``…) move
    aside under their own time. Never raises.
    """
    stamp: str | None = None
    for path in paths:
        for legacy in _legacy_backups(path):
            try:
                _move_aside(legacy, archive_path(path, log_stamp(_started_at(legacy))))
            except OSError:
                pass
        try:
            if path.stat().st_size == 0:
                continue
            stamp = stamp or log_stamp(_started_at(path))
            _move_aside(path, archive_path(path, stamp))
        except OSError:
            continue
    for path in paths:
        prune_archives(path)


def current_log_files(folder: Path) -> list[Path]:
    """Every log a start writes in ``folder``: each ``<name>.log`` that is not an earlier start's."""
    try:
        return sorted(
            entry
            for entry in folder.iterdir()
            if entry.name.endswith(".log") and not _ANY_ARCHIVE.search(entry.name) and entry.is_file()
        )
    except OSError:
        return []


LOG_FILE_KEY = "log_file"

_feature_log_folder: Path | None = None
# Each feature log's stdlib logger; its one handler owns the file.
_feature_files: dict[str, logging.Logger] = {}
_feature_files_lock = threading.Lock()


def set_feature_log_folder(folder: Path | None) -> None:
    """Where feature logs go: this start's log folder. The app sets it when it is created."""
    global _feature_log_folder
    with _feature_files_lock:
        if folder != _feature_log_folder:
            for target in _feature_files.values():
                for handler in target.handlers:
                    handler.close()
                target.handlers = []
            _feature_files.clear()
        _feature_log_folder = folder


def is_feature_log_name(name: object) -> TypeGuard[str]:
    """Short lowercase words joined by hyphens, and not one of the runtime's own logs."""
    return isinstance(name, str) and bool(_FEATURE_LOG_NAME.match(name)) and name not in _RUNTIME_LOG_NAMES


def _feature_file(name: object) -> logging.Logger | None:
    """The logger that writes ``<name>.log``; None before the folder is set or for a bad name."""
    if not is_feature_log_name(name):
        return None
    with _feature_files_lock:
        if _feature_log_folder is None:
            return None
        target = _feature_files.get(name)
        if target is None:
            handler = StartArchiveFileHandler(
                str(_feature_log_folder / f"{name}.log"), encoding="utf-8", delay=True
            )
            handler.setFormatter(logging.Formatter("%(message)s"))
            target = logging.getLogger(f"cairnly.feature.{name}")
            target.handlers = [handler]
            # Every level runtime.log takes; nothing reaches the root logger.
            target.setLevel(logging.DEBUG)
            target.propagate = False
            _feature_files[name] = target
        return target


class FeatureLogRouter:
    """The runtime's last structlog processor: render the line, then send it to
    the feature log the event names with ``log_file`` instead of runtime.log.

    Before the app sets the folder (CLI commands, tests), or for a name that
    is not a feature log's, the line stays in runtime.log with its
    ``log_file=…`` showing, so nothing is lost.
    """

    def __init__(self, renderer: Processor) -> None:
        self._renderer = renderer

    def __call__(self, logger: WrappedLogger, method_name: str, event_dict: EventDict) -> str:
        name = event_dict.pop(LOG_FILE_KEY, None)
        target = _feature_file(name) if name is not None else None
        if name is not None and target is None:
            event_dict[LOG_FILE_KEY] = name
        # ConsoleRenderer, the renderer the runtime passes, returns the line as a str.
        line = str(self._renderer(logger, method_name, event_dict))
        if target is None:
            return line
        level = logging.getLevelNamesMapping().get(
            str(event_dict.get("level", method_name)).upper(), logging.INFO
        )
        target.log(level, line)
        raise structlog.DropEvent


def feature_log(name: str) -> FilteringBoundLogger:
    """A structlog logger whose lines go to ``<name>.log`` beside runtime.log.

    The same as ``structlog.get_logger(name).bind(log_file=name)``, except a
    bad name raises here instead of leaving the lines in runtime.log. Use it
    where a feature's lines would drown runtime.log, e.g.
    ``feature_log("mcp").info("connected", server=alias)``. The file is created
    on the first line, capped at ``MAX_LOG_BYTES`` and moved aside at each
    start like runtime.log, and Settings → Logs lists it.
    """
    if not is_feature_log_name(name):
        raise ValueError(f"{name!r} is not a feature log name: use lowercase words joined by hyphens")
    return structlog.get_logger(name).bind(**{LOG_FILE_KEY: name})


def write_start_line(path: Path, **fields: object) -> None:
    """Open a start's ``runtime.log`` with a line saying so, in structlog's console layout."""
    details = " ".join(f"{key}={value}" for key, value in fields.items() if value is not None)
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} [info     ] {START_LINE_EVENT:<30} {details}".rstrip()
    try:
        with path.open("ab") as log_file:
            log_file.write(f"{line}\n".encode())
    except OSError:
        pass


class StdioLogRotator:
    """Cap a log file that this process's stdout/stderr are redirected into.

    A background thread checks the file size every few seconds. Once it
    reaches ``max_bytes`` the file's content moves aside to
    ``<stem>.<started>.log`` and the file is emptied in place.
    """

    def __init__(
        self,
        path: Path,
        fds: Sequence[int],
        *,
        max_bytes: int = MAX_LOG_BYTES,
        keep: int = KEPT_ARCHIVES,
        interval_seconds: float = _ROTATION_CHECK_SECONDS,
    ) -> None:
        if not fds:
            raise ValueError("StdioLogRotator needs at least one file descriptor")
        self._path = path
        self._fds = tuple(fds)
        self._max_bytes = max_bytes
        self._keep = keep
        self._interval = interval_seconds
        self._stopped = threading.Event()
        self._thread: threading.Thread | None = None
        self._failing = False
        # When the file's current content began: this start, or the last rotation.
        self._part_started_at = first_entry_time(path) or time.time()

    @classmethod
    def for_redirected_stdio(
        cls,
        path: Path,
        *,
        fds: Sequence[int] = (1, 2),
        max_bytes: int = MAX_LOG_BYTES,
        keep: int = KEPT_ARCHIVES,
    ) -> StdioLogRotator | None:
        """Return a rotator when any of ``fds`` writes into ``path``, else None.

        A daemon started from a terminal or by a test keeps its own stdio and
        gets no rotator.
        """
        try:
            target = os.stat(path)
        except OSError:
            return None
        redirected = [fd for fd in fds if _fd_writes_to(fd, target)]
        if not redirected:
            return None
        return cls(path, redirected, max_bytes=max_bytes, keep=keep)

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="runtime-log-rotator", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stopped.set()
        if self._thread is not None:
            # Let a rotation in progress finish before the caller closes stdio.
            self._thread.join(timeout=2.0)

    def _run(self) -> None:
        while not self._stopped.wait(self._interval):
            self.rotate_if_needed()

    def rotate_if_needed(self) -> bool:
        """Rotate when the file reached the cap. File errors are logged once, not raised."""
        try:
            current = os.fstat(self._fds[0])
            if current.st_size < self._max_bytes:
                return False
            # A file renamed away by someone else is theirs now: truncating it
            # would destroy their copy.
            if not os.path.samestat(current, os.stat(self._path)):
                return False
            archive = archive_path(self._path, log_stamp(self._part_started_at))
            _copy(self._path, archive)
            self._truncate()
            self._part_started_at = time.time()
            prune_archives(self._path, keep=self._keep)
        except OSError as exc:
            if not self._failing:
                self._failing = True
                logger.warning("runtime_log_rotation_failed", path=str(self._path), error=str(exc))
            return False
        self._failing = False
        logger.info("runtime_log_rotated", archive=str(archive), size_bytes=current.st_size)
        return True

    def _truncate(self) -> None:
        # POSIX launchers open the file O_APPEND, so writers follow the new end
        # by themselves. Windows handles are not append-only and share one file
        # position across this process and its children: rewind it, or the next
        # write would leave a zero-filled gap the size of the old file. Windows'
        # ftruncate restores the position it found, hence the seek on both sides.
        for fd in self._fds:
            os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(self._fds[0], 0)
        for fd in self._fds:
            os.lseek(fd, 0, os.SEEK_SET)


def _fd_writes_to(fd: int, target: os.stat_result) -> bool:
    try:
        return os.path.samestat(os.fstat(fd), target)
    except OSError:
        return False


class StartArchiveFileHandler(logging.handlers.RotatingFileHandler):
    """A size-capped log file whose full files move aside as ``<stem>.<started>.log``."""

    def __init__(
        self,
        filename: str,
        mode: str = "a",
        maxBytes: int = MAX_LOG_BYTES,  # logging's own keyword names
        encoding: str | None = None,
        delay: bool = False,
        keep: int = KEPT_ARCHIVES,
    ) -> None:
        # backupCount must be positive for RotatingFileHandler to roll over at all.
        super().__init__(filename, mode=mode, maxBytes=maxBytes, backupCount=1, encoding=encoding, delay=delay)
        self._keep = keep
        self._part_started_at = first_entry_time(Path(filename)) or time.time()

    def doRollover(self) -> None:  # logging's own method name
        if self.stream:
            self.stream.close()
            self.stream = None
        path = Path(self.baseFilename)
        _move_aside(path, archive_path(path, log_stamp(self._part_started_at)))
        self._part_started_at = time.time()
        prune_archives(path, keep=self._keep)
        if not self.delay:
            self.stream = self._open()


class QuietProbeAccessFilter(logging.Filter):
    """Drop successful ``/health`` and ``/ready`` lines from uvicorn's access log.

    The desktop polls both every few seconds, which made them most of
    ``access.log``. Failures are kept: they are the interesting ones.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn.access args: (client_addr, method, path_with_query, http_version, status_code)
        args = record.args
        if not isinstance(args, tuple) or len(args) != 5:
            return True
        path, status_code = args[2], args[4]
        if status_code != 200 or not isinstance(path, str):
            return True
        return path.partition("?")[0] not in _QUIET_PROBE_PATHS
