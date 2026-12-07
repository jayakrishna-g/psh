"""Bounded per-stream event history for seq-cursor resume.

A reconnecting client that already holds every event up to ``last_seq`` only
needs the events after it, not a full ``stream_snapshot`` rebuilt from the
session state.  :class:`StreamReplayBuffer` keeps the most recent emitted
payloads of one stream (capped by count and by serialized bytes) and answers
"what came after ``last_seq``?" when, and only when, it still holds every one
of those events.  Anything else returns ``None`` and the caller falls back to
the snapshot.
"""

from __future__ import annotations

import json
from collections import OrderedDict, deque
from dataclasses import dataclass
from typing import Any

DEFAULT_REPLAY_MAX_EVENTS = 4096
DEFAULT_REPLAY_MAX_BYTES = 2 * 1024 * 1024
DEFAULT_REPLAY_MAX_STREAMS = 32

_TERMINAL_EVENTS = frozenset({"done", "error"})


def _payload_size(payload: dict[str, Any]) -> int:
    try:
        return len(json.dumps(payload, separators=(",", ":"), default=str))
    except (TypeError, ValueError):
        return len(repr(payload))


@dataclass(slots=True)
class _BufferedEvent:
    seq: int
    event: str
    payload: dict[str, Any]
    size: int


class StreamReplayBuffer:
    """Recent events of one stream, contiguous by ``seq``.

    ``floor_seq`` is the highest seq the buffer can no longer replay: every
    event with ``floor_seq < seq <= last_seq`` is held.
    """

    def __init__(self, stream_id: str, *, max_events: int, max_bytes: int) -> None:
        self.stream_id = stream_id
        self.max_events = max_events
        self.max_bytes = max_bytes
        self.floor_seq: int | None = None
        self._events: deque[_BufferedEvent] = deque()
        self._bytes = 0

    @property
    def last_seq(self) -> int | None:
        if self._events:
            return self._events[-1].seq
        return self.floor_seq

    @property
    def last_event(self) -> str | None:
        return self._events[-1].event if self._events else None

    def append(self, seq: int, event: str, payload: dict[str, Any]) -> None:
        last = self.last_seq
        if last is None or seq != last + 1:
            # First event, or a seq jump (store reloaded/reset): history before
            # this event is unknown, so nothing older can be replayed.
            self._events.clear()
            self._bytes = 0
            self.floor_seq = seq - 1
        item = _BufferedEvent(seq, event, payload, _payload_size(payload))
        self._events.append(item)
        self._bytes += item.size
        while self._events and (
            len(self._events) > self.max_events or self._bytes > self.max_bytes
        ):
            dropped = self._events.popleft()
            self._bytes -= dropped.size
            self.floor_seq = dropped.seq

    def events_after(
        self, last_seq: int, current_seq: int,
    ) -> list[dict[str, Any]] | None:
        """Events with ``seq > last_seq``, or ``None`` when the gap is not fully held.

        ``current_seq`` is the session's seq; the buffer must end exactly there
        so a replay can never stop short of the stream's real position.
        """
        if self.floor_seq is None or self.last_seq != current_seq:
            return None
        if last_seq < self.floor_seq or last_seq > current_seq:
            return None
        return [
            {"event": item.event, "data": item.payload}
            for item in self._events
            if item.seq > last_seq
        ]


class StreamReplayRegistry:
    """Replay buffers for the most recently active streams, one per chat."""

    def __init__(
        self,
        *,
        max_events: int = DEFAULT_REPLAY_MAX_EVENTS,
        max_bytes: int = DEFAULT_REPLAY_MAX_BYTES,
        max_streams: int = DEFAULT_REPLAY_MAX_STREAMS,
    ) -> None:
        self.max_events = max_events
        self.max_bytes = max_bytes
        self.max_streams = max_streams
        self._buffers: OrderedDict[str, StreamReplayBuffer] = OrderedDict()

    @property
    def enabled(self) -> bool:
        return self.max_events > 0 and self.max_bytes > 0 and self.max_streams > 0

    def record(
        self, chat_id: str, stream_id: str, seq: int, event: str, payload: dict[str, Any],
    ) -> None:
        if not self.enabled:
            return
        buffer = self._buffers.get(chat_id)
        if buffer is None or buffer.stream_id != stream_id:
            buffer = StreamReplayBuffer(
                stream_id, max_events=self.max_events, max_bytes=self.max_bytes,
            )
            self._buffers[chat_id] = buffer
        self._buffers.move_to_end(chat_id)
        buffer.append(seq, event, payload)
        while len(self._buffers) > self.max_streams:
            self._buffers.popitem(last=False)

    def discard(self, chat_id: str) -> None:
        self._buffers.pop(chat_id, None)

    def events_after(
        self,
        chat_id: str,
        stream_id: str,
        last_seq: int,
        current_seq: int,
        *,
        terminal: bool = False,
    ) -> list[dict[str, Any]] | None:
        """Missed events for a client at ``last_seq``, or ``None`` to fall back.

        For a finished stream the buffer must end on its ``done``/``error``
        event; a stream cancelled or interrupted without one is recovered from
        the terminal snapshot instead, which carries the final status.
        """
        buffer = self._buffers.get(chat_id)
        if buffer is None or buffer.stream_id != stream_id:
            return None
        if terminal and buffer.last_event not in _TERMINAL_EVENTS:
            return None
        return buffer.events_after(last_seq, current_seq)
