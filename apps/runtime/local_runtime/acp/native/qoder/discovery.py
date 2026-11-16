"""Where the user's Qoder CLI is: ``qodercli`` on PATH, then where Qoder's installer puts it."""

from __future__ import annotations

import sys
from pathlib import Path

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.native.locate import find_cli

_BINARY = "qodercli.exe" if sys.platform == "win32" else "qodercli"


def _installer_locations() -> list[Path]:
    home = Path.home()
    return [home / ".local" / "bin" / _BINARY, home / ".qoder" / "bin" / _BINARY]


def find_qodercli() -> Path | None:
    return find_cli("qodercli", [path.parent for path in _installer_locations()])


def qoder_config(binary: Path, *, cwd: Path | None = None) -> AcpHarnessConfig:
    """The CLI and environment the SDK runs (the user's whole environment, as from their shell)."""
    return AcpHarnessConfig(name="Qoder Agent", command=str(binary), cwd=cwd, inherit_all_env=True)
