"""Turn timing projection shared with persisted work-duration events."""

from __future__ import annotations

from datetime import datetime


def elapsed_ms(start: str | None, end: str | None) -> int:
    """Milliseconds from one ISO timestamp to a later one; 0 when unknown."""
    if not start or not end:
        return 0
    try:
        elapsed = datetime.fromisoformat(end) - datetime.fromisoformat(start)
    except ValueError:
        return 0
    return max(0, int(elapsed.total_seconds() * 1000))
