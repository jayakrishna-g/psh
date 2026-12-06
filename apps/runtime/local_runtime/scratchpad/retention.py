"""Retention for the harness's terminal-output logs.

Every foreground ``execute`` whose output outgrows the inline result spills
the rest to ``<chat>/scratchpad/work/terminal-output-<id>.log``, and every
background shell writes its transcript there. Nothing ever removed them: one
real install held 686 MB in 198 such files, one of them 672 MB from a single
command. :data:`SPILL_LOG_MAX_BYTES` now bounds each file; this job clears the
ones already written, and the ordinary ones that accumulate afterwards.

These logs are not quite disposable, which is what shapes the rules below. A
tool result that spilled ends with "Full output saved to: <path>", and that
result is persisted in the Chat transcript — so the path outlives the turn,
the session and a restart, and a Chat the user comes back to may still send
the model to read it. A log is therefore removable only when all of:

* the **Chat** has gone quiet — nothing written to ``meta.json`` or a
  ``segment-*.jsonl`` within the retention window. A Chat still in use keeps
  every one of its logs, however old the files themselves are;
* the **log** has gone quiet — a background shell can still be appending
  inside an otherwise silent Chat, and a spill may be open right now;
* **no agent is loaded** for that Chat, which is a stronger test than the
  job's own "nothing is streaming" precondition.

The cost of the window: a Chat left alone for longer than it, then reopened,
still quotes "Full output saved to: <path>" for logs that are gone, and the
model finds the file missing and can only say the output is no longer kept.
The same holds for a Chat that went quiet while waiting for an approval.

Only files named like a terminal-output log are ever deleted. The rest of
``work/`` is what the agent itself produced there — a PDF it wrote, a
screenshot it took, a script it saved — and is never touched, nor is any
subdirectory's content, nor anything reached through a link or junction.
"""

from __future__ import annotations

import re
import stat
import time
from datetime import timedelta
from pathlib import Path
from typing import Annotated, Any

import structlog

from local_runtime.event_bus.providers import get_session_manager
from local_runtime.scheduler import Depends, scheduler
from local_runtime.settings import get_settings

logger = structlog.get_logger(__name__)

#: How long a terminal-output log is worth keeping, counted from the last
#: write to it *and* to its Chat. Matches the runtime's own log retention.
WORK_LOG_RETENTION_DAYS = 14

#: About once a day; nothing here is tied to a clock time.
PRUNE_PERIOD = timedelta(days=1)

#: How long one run may spend deleting. A backlog (one install had 198 files,
#: one of them 672 MB) is cleared over a few runs instead of holding the queue.
PRUNE_BUDGET = timedelta(minutes=5)

#: The names the harness writes in ``work/``: ``terminal-output-<id>.log``,
#: where the id is an exec id, or a shell id and a uuid. Anything else in
#: there belongs to the agent, including ``…log.bak`` and ``notes.log``.
WORK_LOG_NAME = re.compile(r"^terminal-output-[A-Za-z0-9._-]+\.log$")

#: What says a Chat is still alive, for the quiet test.
_TRANSCRIPT_NAMES = ("meta.json",)
_TRANSCRIPT_GLOB = "segment-*.jsonl"


def nothing_streaming(manager: Annotated[Any, Depends(get_session_manager)]) -> bool:
    """True while no chat is streaming: deleting waits for a quiet moment.

    Deliberately this job's own, not runtime.db_maintenance's
    ``no_turn_running``: that one guards writes to ``cairnly.db`` and also waits
    while a chat saves its turn. This job never touches the database, and it
    already skips every Chat with a loaded agent, so it only waits out the
    disk activity of a turn in progress.
    """
    return not manager.has_streaming_agents()


def _data_root() -> Path:
    """This runtime's data directory (a seam for tests).

    Read from settings rather than taken as a service: the data directory is
    user-scoped, and ``get_settings()`` is what resolves that scope for the
    rest of the runtime.
    """
    return get_settings().resolved_data_dir


@scheduler.every(
    id="scratchpad.pruning",
    period=PRUNE_PERIOD,
    when=nothing_streaming,
    timeout=PRUNE_BUDGET + timedelta(minutes=10),
)
def prune_chat_work_logs(manager: Annotated[Any, Depends(get_session_manager)]) -> None:
    """Delete terminal-output logs of Chats that have gone quiet."""
    workspaces = _data_root() / "workspaces"
    if not _is_real_dir(workspaces):
        logger.info("work_log_prune_disabled", reason="no_workspaces_folder", folder=str(workspaces))
        return

    loaded = set(manager.chat_agents.active_chat_ids())
    cutoff = time.time() - WORK_LOG_RETENTION_DAYS * 24 * 60 * 60
    deadline = time.monotonic() + PRUNE_BUDGET.total_seconds()
    removed = 0
    freed = 0
    waiting = 0

    for chat in _chat_dirs(workspaces):
        if chat.name in loaded:
            continue
        work = chat / "scratchpad" / "work"
        if not _is_real_dir(work):
            continue
        if _last_touched(chat) > cutoff:
            # Still in use: its transcript may send the model to these logs.
            continue
        for path in _work_logs(work):
            if time.monotonic() >= deadline:
                waiting += 1
                continue
            size = _prunable_size(path, cutoff)
            if size is None:
                continue
            try:
                path.unlink()
            except OSError as exc:
                # A file another process holds open is normal on Windows; it
                # will be older still tomorrow.
                logger.debug("work_log_prune_skipped", path=str(path), error=str(exc))
                continue
            removed += 1
            freed += size

    # Every run says what it did, a run with nothing to do included, as
    # version pruning does: "ran, found nothing" is then told from "never ran".
    logger.info(
        "work_log_prune_complete",
        removed_files=removed,
        freed_bytes=freed,
        left_for_next_run=waiting,
        retention_days=WORK_LOG_RETENTION_DAYS,
    )


def _is_real_dir(path: Path) -> bool:
    """A directory in its own right: not a file, a symlink or a junction."""
    try:
        metadata = path.lstat()
    except OSError:
        return False
    if not stat.S_ISDIR(metadata.st_mode):
        return False
    is_junction = getattr(path, "is_junction", None)
    return not (is_junction is not None and is_junction())


def _chat_dirs(workspaces: Path) -> list[Path]:
    """``workspaces/<ws>/chats/<chat>`` — two fixed levels, never a walk."""
    chats: list[Path] = []
    for workspace in _children(workspaces):
        root = workspace / "chats"
        if _is_real_dir(root):
            chats.extend(child for child in _children(root) if _is_real_dir(child))
    return chats


def _children(path: Path) -> list[Path]:
    try:
        return sorted(path.iterdir())
    except OSError:
        return []


def _last_touched(chat: Path) -> float:
    """When this Chat was last written to.

    Its transcript is the honest answer. A Chat that was prepared and never
    saved has none, and then its own files are all there is to go on — so an
    old, never-saved Chat's logs are prunable, and a fresh one's are not.
    """
    newest = 0.0
    found = False
    for name in _TRANSCRIPT_NAMES:
        newest = max(newest, _mtime(chat / name))
        found = found or newest > 0
    for segment in chat.glob(_TRANSCRIPT_GLOB):
        found = True
        newest = max(newest, _mtime(segment))
    if found:
        return newest
    for path in chat.rglob("*"):
        # Files only: a directory's own mtime moves whenever anything is
        # added to or removed from it, including by this job.
        if _is_regular_file(path):
            newest = max(newest, _mtime(path))
    return newest


def _is_regular_file(path: Path) -> bool:
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except OSError:
        return False


def _mtime(path: Path) -> float:
    try:
        return path.lstat().st_mtime
    except OSError:
        return 0.0


def _work_logs(work: Path) -> list[Path]:
    return [path for path in _children(work) if WORK_LOG_NAME.match(path.name)]


def _prunable_size(path: Path, cutoff: float) -> int | None:
    """The size of a plain log file old enough to delete, else ``None``."""
    try:
        metadata = path.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(metadata.st_mode):
        return None
    if metadata.st_mtime > cutoff:
        return None
    return metadata.st_size
