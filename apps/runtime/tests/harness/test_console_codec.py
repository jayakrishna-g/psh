"""Console-codec resolution for non-UTF-8 Windows child output.

The decode path must never fail because of an exotic locale, so every branch
here resolves to a usable Python codec name rather than raising.
"""

from __future__ import annotations

import codecs
import sys
from types import SimpleNamespace

import pytest
from local_runtime.harness import console_codec as console_codec_mod
from local_runtime.harness.console_codec import DEFAULT_CODEC, console_codec


def test_resolves_to_a_usable_codec_on_every_platform() -> None:
    """Whatever the host is, the answer must be a real codec."""
    name = console_codec()
    assert codecs.lookup(name).name


def test_posix_uses_utf8_without_touching_win32_apis(monkeypatch) -> None:
    monkeypatch.setattr(console_codec_mod.sys, "platform", "linux")
    monkeypatch.setattr(
        console_codec_mod,
        "_windows_code_page",
        lambda: pytest.fail("must not probe Windows APIs off win32"),
    )
    assert console_codec() == DEFAULT_CODEC


@pytest.mark.skipif(sys.platform != "win32", reason="Windows code-page probe")
def test_win32_resolves_the_host_console_code_page() -> None:
    """On real Windows the answer must track what the host reports.

    Computed from the host rather than hard-coded, so the test is meaningful on
    a Western (for example cp437) runner as well as a Chinese (cp936) one.
    """
    import ctypes

    page = int(ctypes.windll.kernel32.GetConsoleOutputCP()) or int(
        ctypes.windll.kernel32.GetOEMCP()
    )
    expected = f"cp{page}"
    try:
        codecs.lookup(expected)
    except LookupError:
        # An exotic page with no Python codec must degrade, not raise.
        assert console_codec() == DEFAULT_CODEC
    else:
        assert console_codec() == expected


def test_win32_falls_back_when_the_page_is_unreadable(monkeypatch) -> None:
    monkeypatch.setattr(console_codec_mod.sys, "platform", "win32")
    monkeypatch.setattr(console_codec_mod, "_windows_code_page", lambda: 0)
    assert console_codec() == DEFAULT_CODEC


def test_win32_falls_back_when_the_page_has_no_codec(monkeypatch) -> None:
    """An unknown code page must degrade to UTF-8, not raise mid-decode."""
    monkeypatch.setattr(console_codec_mod.sys, "platform", "win32")
    monkeypatch.setattr(console_codec_mod, "_windows_code_page", lambda: 99999)
    assert console_codec() == DEFAULT_CODEC


def test_win32_utf8_console_resolves_to_utf8(monkeypatch) -> None:
    """``chcp 65001`` needs no special case: cp65001 *is* utf-8."""
    monkeypatch.setattr(console_codec_mod.sys, "platform", "win32")
    monkeypatch.setattr(console_codec_mod, "_windows_code_page", lambda: 65001)
    assert codecs.lookup(console_codec()).name == "utf-8"


def test_windows_probe_never_raises(monkeypatch) -> None:
    """A hostile ctypes surface must not break output capture."""
    monkeypatch.setattr(console_codec_mod.sys, "platform", "win32")

    class Boom:
        @property
        def windll(self):  # pragma: no cover - only reached on failure
            raise OSError("no kernel32")

    monkeypatch.setitem(sys.modules, "ctypes", Boom())
    assert console_codec() == DEFAULT_CODEC


def test_windows_probe_prefers_console_output_page(monkeypatch) -> None:
    kernel32 = SimpleNamespace(
        GetConsoleOutputCP=lambda: 936,
        GetOEMCP=lambda: pytest.fail("a console code page must win over the OEM page"),
        GetACP=lambda: 1252,
    )
    monkeypatch.setitem(
        sys.modules, "ctypes", SimpleNamespace(windll=SimpleNamespace(kernel32=kernel32))
    )
    assert console_codec_mod._windows_code_page() == 936


def test_windows_probe_uses_oem_page_without_console(monkeypatch) -> None:
    kernel32 = SimpleNamespace(
        GetConsoleOutputCP=lambda: 0, GetOEMCP=lambda: 437, GetACP=lambda: 1252
    )
    monkeypatch.setitem(
        sys.modules, "ctypes", SimpleNamespace(windll=SimpleNamespace(kernel32=kernel32))
    )
    assert console_codec_mod._windows_code_page() == 437


def test_no_console_fallback_decodes_cmd_output_not_ansi(monkeypatch) -> None:
    from local_runtime.harness.captured_output import decode_terminal_text

    kernel32 = SimpleNamespace(
        GetConsoleOutputCP=lambda: 0, GetOEMCP=lambda: 437, GetACP=lambda: 1252
    )
    monkeypatch.setitem(
        sys.modules, "ctypes", SimpleNamespace(windll=SimpleNamespace(kernel32=kernel32))
    )
    monkeypatch.setattr(console_codec_mod.sys, "platform", "win32")
    # Native cmd.exe bytes captured from a no-console Windows process.
    assert decode_terminal_text(bytes.fromhex("636166820d0a")) == "café\r\n"
