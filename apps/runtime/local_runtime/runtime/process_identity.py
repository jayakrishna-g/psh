"""Process identity used by discovery and signalling, separate from liveness."""

from __future__ import annotations

import math
import sys
import time
from datetime import datetime
from pathlib import Path

import psutil


def process_start_marker(pid: int) -> str | None:
    """Kernel birth evidence plus boot identity, independent of observer clocks."""
    if sys.platform == "darwin":
        from .darwin_process_identity import process_marker

        return process_marker(pid)
    if sys.platform != "linux":
        return None
    try:
        boot_id = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        # comm (field 2) may contain spaces and ')'; the remaining fields begin
        # after the final ')'. starttime is field 22, hence index 19 in the tail.
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        ticks = int(fields[19])
        if boot_id and ticks >= 0:
            return f"{boot_id}:{ticks}"
    except (OSError, IndexError, ValueError):
        pass
    return None


def recorded_process_matches(process: psutil.Process, record: dict) -> bool | None:
    """True identifies an owner, False proves staleness, None is ambiguous."""
    if "process_start_marker" not in record and "process_started_at" not in record:
        return False if _legacy_record_proves_pid_reuse(process, record) else None
    marker = record.get("process_start_marker")
    if isinstance(marker, str) and marker:
        current = process_start_marker(process.pid)
        return current == marker if current is not None else None
    recorded = record.get("process_started_at")
    if (
        isinstance(recorded, bool)
        or not isinstance(recorded, int | float)
        or not math.isfinite(recorded)
        or recorded <= 0
    ):
        return None
    if sys.platform == "darwin":
        from .darwin_process_identity import process_birth

        # Shipped descriptors have no marker. Compare to the kernel timestamp,
        # never psutil's clock-adjusted value cached by a long-lived observer.
        # A descriptor published after an earlier adjustment may be ambiguous;
        # do not discard it or signal a process on that evidence alone.
        birth = process_birth(process.pid)
        if birth is not None and birth[0] + birth[1] / 1_000_000 == recorded:
            return True
        return None
    try:
        current = process.create_time()
        if current == recorded:
            return True
        # Old Linux records contain only wall-clock time. A clock step is not
        # proof that the PID was reused; do not signal or discard that record.
        return None if sys.platform == "linux" else False
    except psutil.NoSuchProcess:
        return False
    except psutil.Error:
        return None


def _legacy_record_proves_pid_reuse(process: psutil.Process, record: dict) -> bool:
    """A later process cannot own a valid, earlier legacy publication."""
    published = record.get("started_at")
    if not isinstance(published, str):
        return False
    try:
        timestamp = datetime.fromisoformat(published)
        created = process.create_time()
        if (
            timestamp.tzinfo is None
            or not math.isfinite(created)
            or not 0 < timestamp.timestamp() < created <= time.time()
        ):
            return False
        # Also rule out a Runtime invocation: clock changes can affect these
        # legacy wall times (Linux even recalculates process birth time).
        # A timestamp discrepancy alone must not admit a second writer.
        command = process.cmdline()
        if not command or any(
            "local_runtime" in arg or "cairnly-local-runtime" in arg for arg in command
        ):
            return False
        return True
    except (ValueError, OverflowError, OSError, psutil.Error):
        return False
