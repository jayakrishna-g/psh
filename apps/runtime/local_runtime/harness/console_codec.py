"""Which text codec a child shell's output bytes are written in.

The runtime must *interpret* the bytes a child produced; it never controls how
the child encodes them (changing the child's code page or environment would
change child behaviour, which is exactly what we must not do). On POSIX the
convention is UTF-8. On Windows, ``cmd.exe`` uses the attached console's output
code page, or the system OEM page for a new console — for example 936 on a
Simplified Chinese install or 437 on a US English install. Other programs may
choose UTF-8 or an ANSI page independently.

Decoding those bytes as UTF-8 with ``errors="replace"`` (the previous
behaviour) turned every non-ASCII character into U+FFFD, so ``chcp``, ``dir``,
``vol`` and any non-ASCII file name rendered as mojibake.

This module only answers "which codec?". Callers pair it with a UTF-8-first
attempt (see ``captured_output``): real UTF-8 decodes cleanly and is used
verbatim, and this codec is consulted only when the bytes are provably not
UTF-8. That ordering keeps UTF-8 output — the common case for developer
tooling on every platform — byte-for-byte unchanged, and confines the
platform codec to the bytes that would otherwise be unreadable.
"""

from __future__ import annotations

import codecs
import sys

#: Codec used when the platform has no better answer. Correct for POSIX, for
#: UTF-8 Windows consoles, and for the tools that emit UTF-8 on any platform.
DEFAULT_CODEC = "utf-8"


def _windows_code_page() -> int:
    """Return the code page a console child writes in, or 0 if unreadable.

    The console output code page wins when this process is attached to a
    console, because ``cmd.exe`` built-ins follow it (a user who ran
    ``chcp 65001`` gets UTF-8 from them). A daemon with no console reports 0,
    while its new ``cmd.exe`` console uses the system OEM page. GetACP is not
    interchangeable: on US English Windows it returns 1252, but cmd.exe emits
    CP437 bytes even when stdout is redirected to a pipe.
    """
    try:
        import ctypes

        windll = getattr(ctypes, "windll", None)
        if windll is None:
            return 0
        kernel32 = windll.kernel32
        console_page = int(kernel32.GetConsoleOutputCP())
        if console_page:
            return console_page
        return int(kernel32.GetOEMCP())
    except Exception:  # pragma: no cover - defensive; never break output on a probe
        return 0


def console_codec() -> str:
    """Codec name to interpret child output with, as a Python codec token.

    Always resolvable: an unreadable or unknown code page falls back to
    :data:`DEFAULT_CODEC` rather than raising, so a decode path can never fail
    because of an exotic locale.
    """
    if sys.platform != "win32":
        return DEFAULT_CODEC
    page = _windows_code_page()
    if not page:
        return DEFAULT_CODEC
    # ``cp65001`` resolves to utf-8, so a UTF-8 console needs no special case.
    name = f"cp{page}"
    try:
        codecs.lookup(name)
    except LookupError:
        return DEFAULT_CODEC
    return name
