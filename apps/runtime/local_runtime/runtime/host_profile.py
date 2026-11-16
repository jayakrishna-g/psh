"""What the agent's tools and commands run on: this runtime's host.

The system prompt and the global ``Machine`` memory describe the host from
here, not from the client: the desktop's own OS and ``$SHELL`` are wrong for a
remote (SSH) or handed-off workspace, and the execute tool never uses the
user's login shell anyway.
"""

from __future__ import annotations

import platform
import sys


def host_os() -> str:
    """``macOS 15.5 (arm64)``, ``Ubuntu 22.04.4 LTS (x86_64)``, ``Windows 10.0.22631 (AMD64)``."""
    system = platform.system()
    arch = platform.machine() or "unknown arch"
    if system == "Darwin":
        name = f"macOS {platform.mac_ver()[0]}".strip()
    elif system == "Windows":
        name = f"Windows {platform.version()}".strip()
    elif system == "Linux":
        try:
            name = platform.freedesktop_os_release().get("PRETTY_NAME") or "Linux"
        except OSError:
            name = f"Linux {platform.release()}".strip()
    else:
        name = f"{system or 'Unknown OS'} {platform.release()}".strip()
    return f"{name} ({arch})"


def command_shell() -> str:
    """The shell the execute tool runs commands in.

    The backend runs ``sh -c <command>`` on POSIX and ``cmd /c`` on Windows
    (``SandboxedLocalBackend._shell_cmd``).
    """
    if sys.platform == "win32":
        return "cmd.exe (cmd /c), not PowerShell"
    return "POSIX sh (sh -c), not the user's login shell"
