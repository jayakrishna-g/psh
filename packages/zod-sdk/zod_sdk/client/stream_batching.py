"""Merge rules for batching streamed-output deltas before they reach the socket.

A model streams one delta per token (20-50 a second). The socket server holds
consecutive deltas of the same kind and target and emits them as one event at
most every :data:`STREAM_DELTA_FLUSH_INTERVAL_SECONDS`, the way T3 Code
coalesces provider text deltas. Concatenating the content field is exactly what
every consumer does with the individual deltas, so a batch builds the same
state (and gets one ``seq``).
"""

from __future__ import annotations

from typing import Any

# How long consecutive deltas may be held before they are emitted together.
STREAM_DELTA_FLUSH_INTERVAL_SECONDS = 0.05

# Delta event → the field whose string content concatenates. Every other field
# identifies the target (e.g. ``call_id``) and must match for a merge.
COALESCED_DELTA_FIELDS: dict[str, str] = {
    "text_delta": "text",
    "reasoning_delta": "text",
    "tool_call_args_delta": "arguments",
}


class PendingDelta:
    """Consecutive same-target deltas waiting to be emitted as one event."""

    __slots__ = ("event", "_base", "_field", "_chunks", "count")

    def __init__(self, event: str, data: dict[str, Any]) -> None:
        self.event = event
        self._field = COALESCED_DELTA_FIELDS[event]
        self._base = {key: value for key, value in data.items() if key != self._field}
        self._chunks = [_content(data.get(self._field))]
        self.count = 1

    def try_merge(self, event: str, data: dict[str, Any]) -> bool:
        """Absorb ``data`` when it continues this delta; leave it alone otherwise."""
        if event != self.event or not isinstance(data.get(self._field, ""), (str, type(None))):
            return False
        if len(data) - (self._field in data) != len(self._base):
            return False
        for key, value in data.items():
            if key != self._field and (key not in self._base or self._base[key] != value):
                return False
        self._chunks.append(_content(data.get(self._field)))
        self.count += 1
        return True

    def payload(self) -> dict[str, Any]:
        return {**self._base, self._field: "".join(self._chunks)}


def _content(value: Any) -> str:
    return value if isinstance(value, str) else ""


def coalescible(event: str, data: dict[str, Any]) -> bool:
    """Whether a delta can start a batch (its content field is text or absent)."""
    field = COALESCED_DELTA_FIELDS.get(event)
    return field is not None and isinstance(data.get(field, ""), (str, type(None)))
