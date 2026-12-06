"""Where the user's Claude Code CLI is.

The native Claude adapter runs the user's own install, signed in as they
signed it in (a claude.ai subscription or an API key), as T3 Code does: Cairnly
never sees the credentials. ``claude`` on PATH first, then the places Claude
Code's own installer puts it.
"""

from __future__ import annotations

import sys
from pathlib import Path

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.native.locate import find_cli

_BINARY = "claude.exe" if sys.platform == "win32" else "claude"


def _installer_locations() -> list[Path]:
    home = Path.home()
    return [
        home / ".local" / "bin" / _BINARY,
        home / ".claude" / "local" / _BINARY,
    ]


def find_claude() -> Path | None:
    return find_cli("claude", [path.parent for path in _installer_locations()])


def claude_config(binary: Path, *, cwd: Path | None = None) -> AcpHarnessConfig:
    """The CLI and environment the SDK runs (the user's whole environment, as from their shell)."""
    return AcpHarnessConfig(name="Claude Agent", command=str(binary), cwd=cwd, inherit_all_env=True)
