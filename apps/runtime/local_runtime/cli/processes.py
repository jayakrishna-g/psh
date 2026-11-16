"""Process liveness and ancestry checks for runtime daemons."""

from __future__ import annotations

import time

import psutil


def _is_process_alive(pid: int) -> bool:
    try:
        if not psutil.pid_exists(pid):
            return False
        return psutil.Process(pid).status() not in (psutil.STATUS_ZOMBIE, psutil.STATUS_DEAD)
    except psutil.NoSuchProcess:
        return False
    except (psutil.Error, OSError):
        # Unreadable process state is not proof of exit.
        return True


def _is_descendant_process(child_pid: int, ancestor_pid: int) -> bool:
    """Return whether ``child_pid`` belongs to ``ancestor_pid``'s process tree."""
    try:
        return any(parent.pid == ancestor_pid for parent in psutil.Process(child_pid).parents())
    except (psutil.Error, OSError):
        return False


def _wait_for_exit(pid: int, timeout: float) -> bool:
    """Poll until ``pid`` is gone or ``timeout`` elapses. Returns True if gone."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _is_process_alive(pid):
            return True
        time.sleep(0.1)
    return not _is_process_alive(pid)
