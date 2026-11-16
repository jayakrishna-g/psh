"""Durable per-turn event log (outbox) — append-then-project.

This is an **append log + projection**, not full event-sourcing: turn events are
appended durably *before* fan-out, and storage/socket are projections over the
log. It closes the JSONL-not-fsync'd durability gap (each append is flushed +
fsync'd) and enables resume/replay from an offset after a disconnect.

A ``TurnLog`` is one append-only JSONL file per turn. ``append`` persists one
``TurnEvent`` wire dict per line; ``replay`` / ``replay_from`` reconstruct the
event sequence for projection or resume.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from local_runtime.chat.stream.events import TurnEvent, from_wire


class TurnLog:
    """Append-only durable log of a single turn's events."""

    def __init__(self, path: str | Path) -> None:
        self._path = Path(path)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._offset = self._count_lines()

    @property
    def path(self) -> Path:
        return self._path

    def append(self, event: TurnEvent) -> int:
        """Durably append one event. Returns its 0-based offset.

        Flushes and fsyncs so the line survives a crash *before* any projection
        (socket emit / storage write) observes the event."""
        line = json.dumps(event.to_wire(), separators=(",", ":"), sort_keys=True)
        with open(self._path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        offset = self._offset
        self._offset += 1
        return offset

    def replay(self) -> list[TurnEvent]:
        """Reconstruct all events in append order (tolerates a torn trailing line)."""
        return self.replay_from(0)

    def replay_from(self, offset: int) -> list[TurnEvent]:
        """Reconstruct events from ``offset`` onward (for resume-after-disconnect)."""
        if not self._path.exists():
            return []
        events: list[TurnEvent] = []
        with open(self._path, encoding="utf-8") as fh:
            for index, raw in enumerate(fh):
                if index < offset:
                    continue
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError:
                    # Torn trailing line from a crash mid-write — stop cleanly.
                    break
                events.append(from_wire(payload))
        return events

    def _count_lines(self) -> int:
        if not self._path.exists():
            return 0
        with open(self._path, encoding="utf-8") as fh:
            return sum(1 for _ in fh)
