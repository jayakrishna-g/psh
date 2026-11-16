"""Bounded output capture shared by foreground and background shells.

The terminal tools must drain children continuously without retaining an
unbounded transcript in memory. Foreground calls preserve an exact small result,
spill complete large output to disk, and return a head/omission/tail preview.
Background calls keep a byte ring plus an absolute read cursor, so rotation is
explicit instead of silently losing unread output.

Decoding is UTF-8 first, then the platform console codec. A child's byte stream
is whatever the child chose to write: developer tooling emits UTF-8, while
Windows ``cmd.exe`` built-ins emit the console/OEM code page (936 on a Chinese
install), which is not valid UTF-8. Picking one codec up front is wrong in one
direction or the other, so we ask UTF-8 first and fall back only for bytes that
cannot be UTF-8 — see ``_DecodeBuffer``.
"""

from __future__ import annotations

import codecs
import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from local_runtime.harness.console_codec import console_codec

logger = logging.getLogger(__name__)


class _DecodeBuffer:
    """Incremental decoder that prefers UTF-8 and falls back per byte stream.

    UTF-8 is used whenever it can decode the stream, and the console codec is
    chosen only once the stream is provably not UTF-8. That keeps UTF-8 output
    byte-for-byte identical while making the platform code page recoverable, and
    the choice is sticky for the life of one capture, including its clipped
    views. A new page is not a new byte stream.

    A truncated multi-byte character at a page or chunk boundary is *not*
    evidence of a non-UTF-8 stream: strict UTF-8 reports it as a pending suffix,
    which is buffered until the rest of the character arrives (or the stream
    ends and the caller renders it as one U+FFFD).

    Shell commands can combine multiple programs with different encodings.
    Already-valid UTF-8 is never reinterpreted on fallback, but arbitrary
    encoding switches and bytes valid in both codecs remain ambiguous. After
    the first invalid UTF-8 sequence, the remainder uses the console codec.
    """

    def __init__(self) -> None:
        self._decoder: codecs.IncrementalDecoder = codecs.getincrementaldecoder("utf-8")(
            errors="strict"
        )
        self._fallback: str | None = None
        self._use_fallback = False

    def decode(self, data: bytes, final: bool = False) -> str:
        if self._use_fallback:
            return self._decoder.decode(data, final=final)
        try:
            # Never ask for ``final`` here: a truncated character at the end of
            # the stream is not a reason to abandon UTF-8, and strict mode
            # buffers it for us instead of raising.
            text = self._decoder.decode(data, final=False)
        except UnicodeDecodeError as exc:
            # The exception's input includes pending bytes from earlier calls.
            # Keep its valid prefix as UTF-8 and retry only the undecoded suffix.
            prefix = exc.object[: exc.start].decode("utf-8")
            self._use_fallback = True
            self._fallback = console_codec()
            logger.debug("child output is not utf-8; decoding remainder with %s", self._fallback)
            self._decoder = codecs.getincrementaldecoder(self._fallback)(errors="replace")
            return prefix + self._decoder.decode(exc.object[exc.start :], final=final)
        if final and self._decoder.getstate()[0]:
            # The stream really is UTF-8 but ends mid-character; render the
            # incomplete tail as one replacement character, as before.
            self._decoder.reset()
            text += "\ufffd"
        return text

    def copy(self) -> _DecodeBuffer:
        """Clone a byte-position checkpoint without retaining consumed text."""
        other = _DecodeBuffer()
        other._fallback = self._fallback
        other._use_fallback = self._use_fallback
        other._decoder = codecs.getincrementaldecoder(self._fallback or "utf-8")(
            errors="replace" if self._use_fallback else "strict"
        )
        other._decoder.setstate(self._decoder.getstate())
        return other

    def pending(self) -> int:
        """Bytes held back because they may start an incomplete character."""
        return len(self._decoder.getstate()[0])

    def discard_pending(self) -> None:
        """Clear a clipped partial character without losing the selected codec."""
        self._decoder.setstate((b"", self._decoder.getstate()[1]))


def _window_decoder(data: bytes, prefix: _DecodeBuffer, start: int) -> tuple[_DecodeBuffer, int]:
    """Restore stream context and skip a character cut by the window's start.

    ``prefix`` represents bytes before ``data``. It carries only decoder state,
    not old output. Use codec state rather than a UTF-8 continuation-byte mask:
    those same byte values can be complete characters or lead bytes in GBK.
    """
    decoder = prefix.copy()
    decoder.decode(data[:start])
    while decoder.pending() and start < len(data):
        text = decoder.decode(data[start : start + 1])
        if text and (len(text) > 1 or decoder.pending()):
            # An invalid clipped prefix emitted a replacement, but this byte
            # begins a new character (already emitted or newly buffered).
            # Replay that byte as part of the window rather than losing it.
            decoder.discard_pending()
            break
        start += 1
    if start == len(data):
        decoder.decode(b"", final=True)  # Discard an entirely clipped character.
    return decoder, start


def _decode_window(data: bytes, prefix: _DecodeBuffer, start: int = 0) -> str:
    decoder, start = _window_decoder(data, prefix, start)
    return decoder.decode(data[start:], final=True)


def _decode(data: bytes) -> str:
    """Decode a self-contained byte run (no continuation expected)."""
    return _DecodeBuffer().decode(data, final=True)


def decode_terminal_text(data: bytes) -> str:
    """Decode a standalone slice of child output for display.

    Public wrapper for callers that inspect output outside the capture classes
    (the stall watchdog reads the current line from a byte tail). Uses the same
    UTF-8-first, console-codec-fallback rule as the captured streams.
    """
    return _decode(data)


#: How much of one command's output is kept on disk. The spill file holds what
#: the inline result had to omit, and its path is handed to the model, so it
#: has to be worth reading: 64 MiB covers a verbose build or test run whole.
#: Past that the file stops growing — one real ``execute`` wrote 672 MB, which
#: no reader would page through and nothing else would ever have removed.
SPILL_LOG_MAX_BYTES = 64 * 1024 * 1024


def _human_bytes(count: int) -> str:
    if count >= 1024 * 1024:
        return f"{count // (1024 * 1024)} MiB"
    if count >= 1024:
        return f"{count // 1024} KiB"
    return f"{count} bytes"


def spill_reference(
    path: Path,
    *,
    truncated: bool,
    cap_bytes: int = SPILL_LOG_MAX_BYTES,
) -> str:
    """How a saved output log is quoted back to the model.

    A truncated log says so. The model otherwise reads this line as a promise
    that the file holds the whole output and reports what it finds there as
    complete. The note comes on the line before, so the text after
    "Full output saved to: " stays the bare path: tests, tools and the model
    all take everything after that marker as the path.
    """
    if not truncated:
        return f"Full output saved to: {path}"
    return (
        f"The log keeps only the first {_human_bytes(cap_bytes)}; the rest was dropped.\n"
        f"Full output saved to: {path}"
    )


class ForegroundCapturedOutput:
    """Bounded capture with exact-small and useful-truncated renderings."""

    def __init__(
        self,
        *,
        max_bytes: int,
        live_tail_bytes: int,
        spill_path: Path | None = None,
        spill_max_bytes: int = SPILL_LOG_MAX_BYTES,
    ) -> None:
        if max_bytes <= 0 or live_tail_bytes <= 0:
            raise ValueError("output limits must be positive")
        self._max_bytes = max_bytes
        self._live_tail_bytes = live_tail_bytes
        self._spill_path = spill_path
        self._spill_max_bytes = spill_max_bytes
        self._spill_bytes = 0
        self._spill_truncated = False
        self._spill_file: BinaryIO | None = None
        self._spill_disabled = False
        self._finalized_path: Path | None = None
        self._exact: bytearray | None = bytearray()
        self._head = bytearray()
        self._tail = bytearray()
        self._live_tail = bytearray()
        self._tail_prefix = _DecodeBuffer()
        self._live_prefix = _DecodeBuffer()
        self.total_bytes = 0
        self.revision = 0

    def append(self, data: bytes) -> None:
        if not data:
            return
        self.total_bytes += len(data)
        self.revision += 1
        self._live_tail.extend(data)
        if len(self._live_tail) > self._live_tail_bytes:
            dropped = len(self._live_tail) - self._live_tail_bytes
            self._live_prefix.decode(bytes(self._live_tail[:dropped]))
            del self._live_tail[:dropped]

        if self._exact is not None:
            self._exact.extend(data)
            if len(self._exact) <= self._max_bytes:
                return
            overflow = bytes(self._exact)
            head_bytes = max(1, self._max_bytes // 4)
            self._head.extend(overflow[:head_bytes])
            self._tail_prefix.decode(bytes(self._head))
            self._tail.extend(overflow[head_bytes:])
            self._exact = None
            self._start_spill(overflow)
        else:
            self._tail.extend(data)
            self._write_spill(data)

        tail_capacity = self._max_bytes - len(self._head)
        if len(self._tail) > tail_capacity:
            dropped = len(self._tail) - tail_capacity
            self._tail_prefix.decode(bytes(self._tail[:dropped]))
            del self._tail[:dropped]

    def tail_bytes(self, max_bytes: int | None = None) -> bytes:
        data = bytes(self._live_tail)
        if max_bytes is not None:
            data = data[-max_bytes:]
        return data

    def tail_text(self, max_bytes: int | None = None) -> str:
        data = bytes(self._live_tail)
        start = max(0, len(data) - max_bytes) if max_bytes is not None else 0
        return _decode_window(data, self._live_prefix, start)

    @property
    def spill_truncated(self) -> bool:
        """Whether output was dropped from the spill file at its cap."""
        return self._spill_truncated

    def _start_spill(self, initial: bytes) -> None:
        if self._spill_path is None or self._spill_disabled:
            return
        try:
            # Exclusive creation refuses an existing file or symlink. The
            # caller supplies a random name below the runtime-owned work root.
            self._spill_file = self._spill_path.open("xb")
        except OSError:
            self._discard_spill()
            return
        self._write_spill(initial)

    def _write_spill(self, data: bytes) -> None:
        if self._spill_file is None:
            return
        room = self._spill_max_bytes - self._spill_bytes
        if len(data) > room:
            # Keep the beginning: it holds the command's own start, and a
            # reader who needs the end has the inline tail of the result.
            data = data[:room]
            self._spill_truncated = True
        if not data:
            return
        try:
            self._spill_file.write(data)
        except OSError:
            self._discard_spill()
            return
        self._spill_bytes += len(data)

    def _discard_spill(self) -> None:
        self._spill_disabled = True
        if self._spill_file is not None:
            try:
                self._spill_file.close()
            except OSError:
                pass
            self._spill_file = None
        if self._spill_path is not None:
            try:
                self._spill_path.unlink(missing_ok=True)
            except OSError:
                pass
        self._finalized_path = None

    def finalize(self) -> Path | None:
        """Close a complete spill file and return its path, if one exists."""
        if self._finalized_path is not None:
            return self._finalized_path
        if self._spill_file is None:
            return None
        try:
            self._spill_file.close()
        except OSError:
            self._discard_spill()
            return None
        self._spill_file = None
        self._finalized_path = self._spill_path
        return self._finalized_path

    def discard(self) -> None:
        """Remove an incomplete spill when execution cannot return a result."""
        self._discard_spill()

    def to_background(self, *, capacity_bytes: int) -> BackgroundCapturedOutput:
        """Transfer capture ownership, creating a complete log only on handoff."""
        if self._spill_file is None and self._exact is not None:
            self._start_spill(bytes(self._exact))
        if self._spill_file is not None:
            try:
                self._spill_file.flush()
            except OSError:
                self._discard_spill()
        capture = BackgroundCapturedOutput(
            capacity_bytes=capacity_bytes,
            log_max_bytes=self._spill_max_bytes,
        )
        capture._buffer = bytearray(self._live_tail)
        capture._buffer_prefix = self._live_prefix.copy()
        capture._total_bytes = self.total_bytes
        capture._revision = self.revision
        capture._log_file = self._spill_file
        capture._log_path = self._spill_path if self._spill_file is not None else None
        # The file keeps growing under new ownership, so the cap travels with
        # it: one budget for the command, not one per capture, and what the
        # spill already dropped stays known.
        capture._log_bytes = self._spill_bytes
        capture._log_truncated = self._spill_truncated
        self._spill_file = None
        return capture

    def render(self, *, suffix: str = "") -> tuple[str, bool]:
        """Return result text and whether any bytes were omitted."""
        if self._exact is not None:
            return _decode(bytes(self._exact)), False

        suffix_bytes = suffix.encode("utf-8")
        output_budget = self._max_bytes - len(suffix_bytes)
        if output_budget <= len(self._head):
            raise ValueError("suffix leaves no room for truncated output")

        # The decimal width of the omitted count affects the marker width, so
        # converge on the final tail allowance (normally in two iterations).
        tail_length = len(self._tail)
        while True:
            dropped = self.total_bytes - len(self._head) - tail_length
            marker = f"\n[... {dropped} bytes omitted ...]\n".encode()
            next_tail_length = max(
                0, min(len(self._tail), output_budget - len(self._head) - len(marker))
            )
            if next_tail_length == tail_length:
                break
            tail_length = next_tail_length
        tail = _decode_window(bytes(self._tail), self._tail_prefix, len(self._tail) - tail_length)
        # Runtime-authored metadata is Unicode, not part of the child's codec.
        return _decode(bytes(self._head)) + marker.decode("ascii") + tail + suffix, True


@dataclass(frozen=True)
class BackgroundOutputPage:
    text: str
    next_offset: int
    dropped_bytes: int
    has_more: bool


class BackgroundCapturedOutput:
    """Thread-safe byte ring with a bounded on-disk transcript."""

    def __init__(
        self,
        *,
        capacity_bytes: int,
        log_path: Path | None = None,
        log_max_bytes: int = SPILL_LOG_MAX_BYTES,
    ) -> None:
        if capacity_bytes <= 0:
            raise ValueError("capacity_bytes must be positive")
        self._capacity_bytes = capacity_bytes
        self._buffer = bytearray()
        self._buffer_prefix = _DecodeBuffer()
        self._total_bytes = 0
        self._revision = 0
        self._lock = threading.Lock()
        self._log_path: Path | None = None
        self._log_file: BinaryIO | None = None
        self._log_max_bytes = log_max_bytes
        self._log_bytes = 0
        self._log_truncated = False
        self._finished = False
        if log_path is not None:
            try:
                # Unbuffered writes make a running shell's transcript readable
                # immediately. Exclusive creation also refuses existing links.
                self._log_file = log_path.open("xb", buffering=0)
                self._log_path = log_path
            except OSError:
                self._discard_log()

    def __len__(self) -> int:
        with self._lock:
            return len(self._buffer)

    @property
    def total_bytes(self) -> int:
        with self._lock:
            return self._total_bytes

    @property
    def revision(self) -> int:
        with self._lock:
            return self._revision

    @property
    def full_output_path(self) -> Path | None:
        with self._lock:
            return self._log_path

    @property
    def log_truncated(self) -> bool:
        """Whether output was dropped from the transcript at its cap."""
        with self._lock:
            return self._log_truncated

    def append(self, data: bytes) -> None:
        if not data:
            return
        with self._lock:
            self._write_log(data)
            self._buffer.extend(data)
            self._total_bytes += len(data)
            self._revision += 1
            if len(self._buffer) > self._capacity_bytes:
                dropped = len(self._buffer) - self._capacity_bytes
                self._buffer_prefix.decode(bytes(self._buffer[:dropped]))
                del self._buffer[:dropped]

    def _write_log(self, data: bytes) -> None:
        """Append to the transcript until its cap; caller holds the lock."""
        if self._log_file is None:
            return
        room = self._log_max_bytes - self._log_bytes
        if len(data) > room:
            # Keep the beginning; a reader who needs the end pages the ring.
            data = data[:room]
            self._log_truncated = True
        if not data:
            return
        try:
            self._log_file.write(data)
            # A spill file handed over by the foreground capture is buffered,
            # unlike one opened here; flushing keeps a running shell's
            # transcript readable immediately either way.
            self._log_file.flush()
        except OSError:
            self._discard_log()
            return
        self._log_bytes += len(data)

    def _discard_log(self) -> None:
        if self._log_file is not None:
            try:
                self._log_file.close()
            except OSError:
                pass
            self._log_file = None
        if self._log_path is not None:
            try:
                self._log_path.unlink(missing_ok=True)
            except OSError:
                pass
        self._log_path = None

    def discard(self) -> None:
        """Remove the transcript of a command that never started."""
        with self._lock:
            self._discard_log()

    def finalize(self) -> Path | None:
        """Close the complete transcript while retaining its discoverable path."""
        with self._lock:
            self._finished = True
            if self._log_file is not None:
                try:
                    self._log_file.close()
                except OSError:
                    self._discard_log()
                    return None
                self._log_file = None
            return self._log_path

    def tail_text(self, max_bytes: int) -> str:
        return self.snapshot(max_bytes)[0]

    def snapshot(self, max_bytes: int) -> tuple[str, int]:
        """Return a tail and its matching monotonic byte revision atomically."""
        if max_bytes <= 0:
            return "", self.total_bytes
        with self._lock:
            clipped = self._total_bytes > min(len(self._buffer), max_bytes)
            data = bytes(self._buffer)
            text = _decode_window(data, self._buffer_prefix, max(0, len(data) - max_bytes))
            revision = self._total_bytes
        return ("…\n" if clipped else "") + text, revision

    def read_from(self, offset: int, *, max_bytes: int) -> BackgroundOutputPage:
        if max_bytes <= 0:
            raise ValueError("max_bytes must be positive")
        with self._lock:
            buffer_start = self._total_bytes - len(self._buffer)
            requested = min(max(0, offset), self._total_bytes)
            start = max(requested, buffer_start)
            data = bytes(self._buffer)
            page_decoder, relative = _window_decoder(
                data, self._buffer_prefix, start - buffer_start
            )
            start = buffer_start + relative
            dropped = max(0, start - requested)
            available = self._total_bytes - start
            take = min(max_bytes, available)
            decoder = page_decoder.copy()
            final = self._finished and take == available
            text = decoder.decode(data[relative : relative + take], final=final)
            pending = decoder.pending()
            # Tiny requested pages must still make progress on one complete
            # character. Normal 12KB pages never need this <=3-byte allowance.
            if not text and take < available and take < 4:
                take = min(4, available)
                decoder = page_decoder.copy()
                final = self._finished and take == available
                text = decoder.decode(data[relative : relative + take], final=final)
                pending = decoder.pending()
            next_offset = start + take - pending
            # A partial last character is not another ready page; the cursor
            # stays before it until append completes it or finalize marks EOF.
            has_more = take < available and next_offset > start

        parts: list[str] = []
        if dropped:
            parts.append(f"[... {dropped} bytes dropped before they could be read ...]\n")
        parts.append(text)
        if has_more:
            parts.append("\n[... more output available; call read_output again ...]")
        return BackgroundOutputPage(
            text="".join(parts),
            next_offset=next_offset,
            dropped_bytes=dropped,
            has_more=has_more,
        )
