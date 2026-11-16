"""Simulate a slow native watcher constructor that retains the Python GIL."""

import ctypes
import os
import sys
from pathlib import Path

import watchfiles.main

_real_notify = watchfiles.main.RustNotify


def slow_notify(*args, **kwargs):
    marker = Path(os.environ["TEST_WATCH_MARKER"])
    marker.write_text(str(os.getpid()))
    milliseconds = int(os.environ.get("TEST_WATCH_DELAY_MS", "1500"))
    # PyDLL deliberately retains the GIL, unlike CDLL or time.sleep.
    if sys.platform == "win32":
        ctypes.PyDLL("kernel32").Sleep(milliseconds)
    else:
        ctypes.PyDLL(None).usleep(milliseconds * 1000)
    watcher = _real_notify(*args, **kwargs)
    marker.with_suffix(".ready").touch()
    return watcher


watchfiles.main.RustNotify = slow_notify
