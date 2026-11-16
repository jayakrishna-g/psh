"""Bounded terminal-output capture primitives."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from local_runtime.harness.captured_output import (
    BackgroundCapturedOutput,
    ForegroundCapturedOutput,
    _DecodeBuffer,
    decode_terminal_text,
    spill_reference,
)

#: Real ``chcp`` output from a Simplified Chinese Windows install: the console
#: code page is 936, so ``cmd.exe`` writes GBK bytes, not UTF-8. Captured from a
#: live host rather than hand-authored so the regression stays honest.
_CHCP_GBK = bytes.fromhex("bbeeb6afb4fac2ebd2b33a203933360d0a")
_CHCP_TEXT = "活动代码页: 936\r\n"


def test_background_pages_preserve_utf8_boundaries() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=200_000)
    capture.append(b"a" * 99_999 + "😀Z".encode())
    first = capture.read_from(0, max_bytes=100_000)
    second = capture.read_from(first.next_offset, max_bytes=100_000)
    assert first.text.split("\n[... more output")[0] + second.text == "a" * 99_999 + "😀Z"
    assert first.dropped_bytes == second.dropped_bytes == 0


def test_background_read_waits_for_incomplete_utf8_character() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=100)
    data = "😀".encode()
    capture.append(data[:2])
    first = capture.read_from(0, max_bytes=100)
    assert first.text == ""
    assert first.next_offset == 0
    assert first.has_more is False
    capture.append(data[2:])
    second = capture.read_from(first.next_offset, max_bytes=100)
    assert second.text == "😀"
    assert second.next_offset == len(data)


def test_background_final_partial_character_does_not_stick_forever() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=100)
    capture.append(b"\xf0\x9f")
    capture.finalize()
    page = capture.read_from(0, max_bytes=100)
    assert page.text == "�"
    assert page.next_offset == 2


def test_background_rotation_counts_orphan_utf8_bytes_as_dropped() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=4)
    capture.append("😀Z".encode())
    page = capture.read_from(0, max_bytes=100)
    assert page.text == "[... 4 bytes dropped before they could be read ...]\nZ"
    assert page.dropped_bytes == 4
    assert page.next_offset == 5


def test_background_tiny_page_makes_progress_on_multibyte_character() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=100)
    capture.append("😀Z".encode())
    first = capture.read_from(0, max_bytes=1)
    assert first.text.startswith("😀\n[... more output")
    assert first.next_offset == 4
    assert capture.read_from(first.next_offset, max_bytes=1).text == "Z"


def test_foreground_capture_preserves_small_output_in_append_order() -> None:
    capture = ForegroundCapturedOutput(max_bytes=100, live_tail_bytes=20)

    capture.append(b"OUT1")
    capture.append(b"ERR1")
    capture.append(b"OUT2")
    output, truncated = capture.render()

    assert output == "OUT1ERR1OUT2"
    assert truncated is False
    assert capture.total_bytes == 12
    assert capture.revision == 3


def test_foreground_capture_keeps_head_and_tail_and_spills_complete_output(tmp_path) -> None:
    spill_path = tmp_path / "full.log"
    capture = ForegroundCapturedOutput(
        max_bytes=512,
        live_tail_bytes=24,
        spill_path=spill_path,
    )

    chunks = [b"HEAD:" + b"a" * 80, b"middle:" + b"b" * 600, b"TAIL:" + b"z" * 40]
    for chunk in chunks:
        capture.append(chunk)
    full_output_path = capture.finalize()
    suffix = f"\n\nFull output saved to: {full_output_path}"
    output, truncated = capture.render(suffix=suffix)

    assert truncated is True
    assert output.startswith("HEAD:")
    assert "TAIL:" + "z" * 40 in output
    assert "bytes omitted" in output
    assert output.endswith(suffix)
    assert len(output.encode()) <= 512
    assert full_output_path == spill_path
    assert spill_path.read_bytes() == b"".join(chunks)
    assert capture.tail_text(24) == "z" * 24


def test_foreground_capture_does_not_create_spill_for_small_output(tmp_path) -> None:
    spill_path = tmp_path / "unused.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=20,
        spill_path=spill_path,
    )

    capture.append(b"small")

    assert capture.finalize() is None
    assert not spill_path.exists()


def test_background_capture_reports_rotated_bytes_and_keeps_latest_tail() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=32)
    capture.append(b"old:" + b"x" * 40)
    capture.append(b"TAIL")

    page = capture.read_from(0, max_bytes=100)

    assert page.next_offset == capture.total_bytes
    assert page.dropped_bytes == capture.total_bytes - 32
    assert "bytes dropped" in page.text
    assert page.text.endswith("TAIL")
    assert capture.tail_text(12).endswith("TAIL")


def test_background_capture_pages_without_discarding_unread_output() -> None:
    capture = BackgroundCapturedOutput(capacity_bytes=64)
    capture.append(b"0123456789")

    first = capture.read_from(0, max_bytes=4)
    second = capture.read_from(first.next_offset, max_bytes=4)
    third = capture.read_from(second.next_offset, max_bytes=4)

    assert first.text.startswith("0123")
    assert "more output available" in first.text
    assert second.text.startswith("4567")
    assert third.text == "89"
    assert third.next_offset == 10


def test_background_capture_persists_complete_output_beyond_ring(tmp_path) -> None:
    log_path = tmp_path / "background.log"
    capture = BackgroundCapturedOutput(capacity_bytes=8, log_path=log_path)

    capture.append(b"HEAD")
    capture.append(b"-MIDDLE-")
    capture.append(b"TAIL")

    assert capture.finalize() == log_path
    assert capture.full_output_path == log_path
    assert log_path.read_bytes() == b"HEAD-MIDDLE-TAIL"
    assert capture.read_from(0, max_bytes=100).text.endswith("LE-TAIL")


# ── Non-UTF-8 child output (Windows console code page) ──────────────────────
# The runtime decodes bytes the *child* chose to write. Windows ``cmd.exe``
# built-ins write the console/OEM code page (936 on a Chinese install), which
# is not valid UTF-8; decoding it as UTF-8 with ``errors="replace"`` produced a
# wall of U+FFFD. These tests pin the recovery without letting UTF-8 regress.


def test_console_bytes_decode_with_the_platform_codec_not_replacement_chars(monkeypatch) -> None:
    """The exact mojibake regression: real GBK bytes must stay readable."""
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    assert decode_terminal_text(_CHCP_GBK) == _CHCP_TEXT


@pytest.mark.skipif(sys.platform != "win32", reason="Windows console code page")
def test_console_bytes_decode_on_a_real_gbk_console() -> None:
    """End-to-end on the host that actually produced these bytes.

    Skipped unless the machine's console code page really is 936, so a UTF-8
    Windows CI runner does not assert a code page it does not have.
    """
    import ctypes

    if int(ctypes.windll.kernel32.GetConsoleOutputCP() or ctypes.windll.kernel32.GetOEMCP()) != 936:
        pytest.skip("host console code page is not 936")
    assert decode_terminal_text(_CHCP_GBK) == _CHCP_TEXT


@pytest.mark.parametrize(
    ("codec", "data", "expected"),
    [("cp936", _CHCP_GBK, _CHCP_TEXT), ("cp1252", b"caf\xe9\r\n", "café\r\n")],
)
def test_console_bytes_decode_apart_from_the_console_code_page(
    monkeypatch, codec, data, expected
) -> None:
    """Recovery must not depend on the host running a Chinese code page.

    ``cp936`` bytes appear on a Chinese install; the same bug reaches a Western
    host through ``cp1252``. Forcing the platform codec keeps this assertion
    meaningful on a UTF-8 CI runner.
    """
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: codec)
    assert decode_terminal_text(data) == expected


def test_foreground_capture_decodes_console_bytes(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = ForegroundCapturedOutput(max_bytes=4096, live_tail_bytes=4096)

    capture.append(_CHCP_GBK)
    output, truncated = capture.render()

    assert output == _CHCP_TEXT
    assert truncated is False
    assert capture.tail_text() == _CHCP_TEXT


def test_background_capture_pages_console_bytes(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=4096)

    capture.append(_CHCP_GBK)
    capture.finalize()
    page = capture.read_from(0, max_bytes=4096)

    assert page.text == _CHCP_TEXT
    assert page.next_offset == len(_CHCP_GBK)


def test_console_bytes_split_mid_character_across_appends(monkeypatch) -> None:
    """A GBK character cut at a chunk boundary must not become garbage."""
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = ForegroundCapturedOutput(max_bytes=4096, live_tail_bytes=4096)

    # Cut between the two bytes of the lead GBK character.
    capture.append(_CHCP_GBK[:1])
    capture.append(_CHCP_GBK[1:])
    output, _ = capture.render()

    assert output == _CHCP_TEXT


def test_utf8_output_is_decoded_as_utf8_not_the_console_codec(monkeypatch) -> None:
    """UTF-8 must win: a Chinese host must not mangle UTF-8 tool output."""
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = ForegroundCapturedOutput(max_bytes=4096, live_tail_bytes=4096)

    capture.append("环境 日本\r\n".encode())
    output, _ = capture.render()

    assert output == "环境 日本\r\n"


def test_background_utf8_pages_are_unaffected_by_the_console_codec(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=4096)

    capture.append("环境 日本\r\n".encode())
    capture.finalize()
    page = capture.read_from(0, max_bytes=4096)

    assert page.text == "环境 日本\r\n"


def test_utf8_truncated_at_stream_end_is_still_one_replacement_char() -> None:
    """A stream that is genuinely UTF-8 but ends mid-character is not GBK."""
    assert decode_terminal_text(b"\xf0\x9f") == "\ufffd"


def test_console_fallback_preserves_valid_utf8_prefix(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    data = "UTF-8: 环境\n".encode() + _CHCP_GBK
    assert decode_terminal_text(data) == "UTF-8: 环境\n" + _CHCP_TEXT


def test_console_fallback_keeps_pending_bytes_from_previous_chunk(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    decoder = _DecodeBuffer()
    assert decoder.decode(b"\xc4") == ""
    assert decoder.decode(b"\xe3", final=True) == "你"


def test_background_pages_keep_the_detected_console_codec(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=32)
    # The second GBK character happens to also be valid UTF-8 (U+0228).
    capture.append(bytes.fromhex("b0e6c8a8"))
    capture.finalize()
    first = capture.read_from(0, max_bytes=2)
    second = capture.read_from(first.next_offset, max_bytes=2)
    assert first.text.startswith("版\n")
    assert second.text == "权"
    assert second.next_offset == 4
    assert capture.snapshot(2)[0] == "…\n权"


def test_background_rotation_does_not_treat_gbk_leads_as_utf8_continuations(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=4)
    capture.append(b"old:" + bytes.fromhex("b0e6c8a8"))
    capture.finalize()
    page = capture.read_from(0, max_bytes=32)
    assert page.text == "[... 4 bytes dropped before they could be read ...]\n版权"
    assert page.dropped_bytes == 4


def test_background_rotation_keeps_codec_after_its_evidence_is_dropped(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=2)
    capture.append(bytes.fromhex("b0e6c8a8"))
    capture.finalize()
    page = capture.read_from(0, max_bytes=32)
    assert page.text == "[... 2 bytes dropped before they could be read ...]\n权"
    assert capture.snapshot(2)[0] == "…\n权"


def test_foreground_console_preview_preserves_unicode_log_path(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    path = tmp_path / "环境.log"
    capture = ForegroundCapturedOutput(max_bytes=1024, live_tail_bytes=20, spill_path=path)
    raw = _CHCP_GBK * 100
    capture.append(raw)
    assert capture.finalize() == path
    suffix = f"\nFull output saved to: {path}"
    text, truncated = capture.render(suffix=suffix)
    assert truncated is True
    assert text.endswith(suffix)
    assert path.read_bytes() == raw


def test_foreground_tail_keeps_codec_after_its_evidence_is_dropped(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = ForegroundCapturedOutput(max_bytes=100, live_tail_bytes=2)
    capture.append(bytes.fromhex("b0e6c8a8"))
    assert capture.tail_text() == "权"


@pytest.mark.parametrize("chunk_size", [1, 2, 3, 4, 7, 100])
def test_console_fallback_is_independent_of_chunk_boundaries(monkeypatch, chunk_size) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    data = "UTF-8: 环境\n".encode() + _CHCP_GBK + "版权".encode("gbk")
    decoder = _DecodeBuffer()
    parts = [decoder.decode(data[i : i + chunk_size]) for i in range(0, len(data), chunk_size)]
    parts.append(decoder.decode(b"", final=True))
    assert "".join(parts) == "UTF-8: 环境\n" + _CHCP_TEXT + "版权"


@pytest.mark.parametrize("page_size", [1, 2, 3, 4, 7])
def test_background_console_pages_preserve_character_boundaries(monkeypatch, page_size) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=100)
    data = _CHCP_GBK + "版权".encode("gbk")
    capture.append(data)
    capture.finalize()
    offset = 0
    parts = []
    while offset < len(data):
        # UI snapshots must not affect the independent read cursor or its codec.
        assert capture.snapshot(2)[0] == "…\n权"
        page = capture.read_from(offset, max_bytes=page_size)
        assert page.next_offset > offset
        assert page.dropped_bytes == 0
        parts.append(page.text.split("\n[... more output")[0])
        offset = page.next_offset
    assert "".join(parts) == _CHCP_TEXT + "版权"


def test_background_read_waits_for_incomplete_console_character(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = BackgroundCapturedOutput(capacity_bytes=100)
    capture.append(_CHCP_GBK + b"\xc4")
    first = capture.read_from(0, max_bytes=100)
    assert first.text == _CHCP_TEXT
    assert first.next_offset == len(_CHCP_GBK)
    assert first.has_more is False
    capture.append(b"\xe3")
    second = capture.read_from(first.next_offset, max_bytes=100)
    assert second.text == "你"
    assert second.next_offset == len(_CHCP_GBK) + 2


@pytest.mark.parametrize("tail_bytes", range(1, 8))
def test_clipped_utf8_tail_does_not_fall_back_to_console_codec(monkeypatch, tail_bytes) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    raw = "start: 环境Z".encode()
    capture = ForegroundCapturedOutput(max_bytes=100, live_tail_bytes=tail_bytes)
    capture.append(raw)
    assert capture.tail_text() == raw[-tail_bytes:].decode("utf-8", errors="ignore")


def test_foreground_truncated_tail_keeps_codec_after_its_evidence_is_dropped(monkeypatch) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: "cp936")
    capture = ForegroundCapturedOutput(max_bytes=128, live_tail_bytes=20)
    capture.append(_CHCP_GBK + b"x" * 1000 + "权".encode("gbk"))
    text, truncated = capture.render()
    assert truncated is True
    assert text.startswith(_CHCP_TEXT)
    assert text.endswith("权")


@pytest.mark.parametrize(
    ("codec", "raw", "expected"),
    [("utf-8", b"\xe2Z", "Z"), ("utf-8", b"\xe2\xc3\xa9", "é"), ("cp936", b"\x81\n", "\n")],
)
def test_rotation_of_invalid_prefix_keeps_the_next_character(
    monkeypatch, codec, raw, expected
) -> None:
    monkeypatch.setattr("local_runtime.harness.captured_output.console_codec", lambda: codec)
    capture = BackgroundCapturedOutput(capacity_bytes=len(raw) - 1)
    capture.append(raw)
    capture.finalize()
    page = capture.read_from(0, max_bytes=100)
    assert page.text == "[... 1 bytes dropped before they could be read ...]\n" + expected
    assert page.dropped_bytes == 1
    assert page.next_offset == len(raw)


# ── On-disk log cap ──────────────────────────────────────────────────────
#
# The spill file is the only copy of a command's full output, and its path is
# handed to the model ("Full output saved to: …") and persisted in the chat
# transcript. It was written with no size limit at all: one real ``execute``
# left a 672 MB log that nothing ever removed. The cap bounds the file; the
# reference text says so, rather than letting the model believe it has
# everything.


def test_foreground_spill_stops_at_its_cap(tmp_path) -> None:
    spill = tmp_path / "terminal-output-exec_one_append.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=50,
        spill_path=spill,
        spill_max_bytes=1_000,
    )
    capture.append(b"a" * 5_000)
    assert capture.finalize() == spill
    assert spill.stat().st_size == 1_000
    assert capture.spill_truncated is True
    # The capture still knows, and reports, the real size of the output.
    assert capture.total_bytes == 5_000


def test_foreground_spill_stops_at_its_cap_across_appends(tmp_path) -> None:
    spill = tmp_path / "terminal-output-exec_many_appends.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=50,
        spill_path=spill,
        spill_max_bytes=1_000,
    )
    for _ in range(10):
        capture.append(b"b" * 500)
    assert capture.finalize() == spill
    assert spill.stat().st_size == 1_000
    assert capture.spill_truncated is True


def test_foreground_spill_under_its_cap_keeps_every_byte(tmp_path) -> None:
    spill = tmp_path / "terminal-output-exec_small.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=50,
        spill_path=spill,
        spill_max_bytes=1_000,
    )
    capture.append(b"c" * 400)
    assert capture.finalize() == spill
    assert spill.read_bytes() == b"c" * 400
    assert capture.spill_truncated is False


def test_background_log_stops_at_its_cap(tmp_path) -> None:
    log = tmp_path / "terminal-output-bg_capped.log"
    capture = BackgroundCapturedOutput(
        capacity_bytes=100,
        log_path=log,
        log_max_bytes=1_000,
    )
    capture.append(b"d" * 5_000)
    assert capture.finalize() == log
    assert log.stat().st_size == 1_000
    assert capture.log_truncated is True


def test_background_log_cap_does_not_disturb_paging(tmp_path) -> None:
    log = tmp_path / "terminal-output-bg_paging.log"
    capture = BackgroundCapturedOutput(
        capacity_bytes=200,
        log_path=log,
        log_max_bytes=10,
    )
    capture.append(b"e" * 150)
    capture.finalize()
    page = capture.read_from(0, max_bytes=200)
    assert page.text == "e" * 150
    assert page.dropped_bytes == 0
    assert capture.log_truncated is True


def test_spill_reference_marks_a_truncated_log() -> None:
    reference = spill_reference(Path("x.log"), truncated=True, cap_bytes=1_000)
    assert reference == (
        "The log keeps only the first 1000 bytes; the rest was dropped.\n"
        "Full output saved to: x.log"
    )


def test_spill_reference_is_plain_for_a_complete_log() -> None:
    assert spill_reference(Path("x.log"), truncated=False) == "Full output saved to: x.log"


def test_spill_reference_names_the_default_cap_in_mib() -> None:
    reference = spill_reference(Path("x.log"), truncated=True)
    assert reference == (
        "The log keeps only the first 64 MiB; the rest was dropped.\n"
        "Full output saved to: x.log"
    )


def test_the_path_stays_extractable_from_a_truncated_reference(tmp_path) -> None:
    """Everything after the marker is the path, as the harness tests and the
    model read it, truncated or not."""
    log = tmp_path / "terminal-output-exec_1.log"
    for truncated in (False, True):
        reference = spill_reference(log, truncated=truncated)
        assert Path(reference.rsplit("Full output saved to: ", 1)[1]) == log


def test_handoff_carries_what_the_spill_already_dropped(tmp_path) -> None:
    # A foreground command that outgrew its cap and is then backgrounded must
    # not get a second budget, nor forget that output was dropped.
    spill = tmp_path / "terminal-output-exec_handoff_full.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=50,
        spill_path=spill,
        spill_max_bytes=1_000,
    )
    capture.append(b"a" * 5_000)
    assert capture.spill_truncated is True

    background = capture.to_background(capacity_bytes=200)
    background.append(b"b" * 500)
    background.finalize()

    assert spill.stat().st_size == 1_000
    assert background.log_truncated is True


def test_handoff_keeps_counting_against_the_same_cap(tmp_path) -> None:
    spill = tmp_path / "terminal-output-exec_handoff_room.log"
    capture = ForegroundCapturedOutput(
        max_bytes=100,
        live_tail_bytes=50,
        spill_path=spill,
        spill_max_bytes=1_000,
    )
    capture.append(b"a" * 400)
    assert capture.spill_truncated is False

    background = capture.to_background(capacity_bytes=200)
    background.append(b"b" * 5_000)
    background.finalize()

    # 400 from the foreground plus the 600 of room that were left.
    assert spill.stat().st_size == 1_000
    assert background.log_truncated is True
