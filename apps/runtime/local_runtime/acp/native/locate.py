"""Finding an agent's CLI, and the command line to install it.

A desktop app launched from the Dock or Start menu does not inherit the PATH
the user's shell sets up, so a CLI on the user's PATH in a terminal can be
missing from the runtime's. Besides PATH, the places installers put CLIs are
checked: ``~/.local/bin`` (Claude Code's, Codex's and Qoder's installers),
Homebrew's folders, and npm's global folder on Windows.
"""

from __future__ import annotations

import os
import shutil
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path

WINDOWS = sys.platform == "win32"


def user_bin_dirs() -> list[Path]:
    """Where CLI installers put executables, whatever the runtime's PATH says."""
    home = Path.home()
    dirs = [home / ".local" / "bin"]
    if WINDOWS:
        appdata = os.environ.get("APPDATA")
        if appdata:
            dirs.append(Path(appdata) / "npm")
    else:
        dirs += [Path("/opt/homebrew/bin"), Path("/usr/local/bin")]
    return dirs


def find_cli(name: str, extra: Sequence[Path] = ()) -> Path | None:
    """``name`` on PATH, else in ``extra`` or :func:`user_bin_dirs` (first found)."""
    on_path = shutil.which(name)
    if on_path:
        return Path(on_path)
    names = [f"{name}.exe", f"{name}.cmd"] if WINDOWS else [name]
    for folder in [*extra, *user_bin_dirs()]:
        for candidate in names:
            path = folder / candidate
            if path.is_file() and os.access(path, os.X_OK):
                return path
    return None


def install_command(commands: Mapping[str, str]) -> str | None:
    """The install command for this platform (``win32`` or ``posix``), if the agent has one."""
    return commands.get("win32" if WINDOWS else "posix")
