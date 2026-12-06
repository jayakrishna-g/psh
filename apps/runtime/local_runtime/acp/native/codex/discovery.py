"""Where the Codex binary is: the user's own, or the one Settings › Agents installed.

The app-server ships inside the ``codex`` binary. A ``codex`` on the user's
PATH comes first (it is the one they keep signed in and up to date); the
Codex agent from the ACP registry (``codex-acp``) carries a pinned binary of
its own under Cairnly's agents folder, used when there is no other.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.native.locate import find_cli

_BINARY = "codex.exe" if sys.platform == "win32" else "codex"
# The registry agent's npm prefix (``<version>/npm``, see the installer) holds
# the platform package's native binary, under ``lib/node_modules`` on POSIX
# and ``node_modules`` on Windows, nested in the agent or hoisted beside it.
# Exact patterns: this runs whenever the composer lists harnesses.
_PLATFORM_BINARY = f"@openai/codex-*/vendor/*/bin/{_BINARY}"
_REGISTRY_PATTERNS = tuple(
    f"*/npm/{modules}/{nesting}{_PLATFORM_BINARY}"
    for modules in ("lib/node_modules", "node_modules")
    for nesting in ("@agentclientprotocol/codex-acp/node_modules/", "")
)


def registry_binary(data_dir: Path | None) -> Path | None:
    """The newest binary the registry's Codex agent installed, if any."""
    if data_dir is None:
        return None
    root = data_dir / "acp" / "agents" / "codex-acp"
    if not root.is_dir():
        return None
    found = [
        path for pattern in _REGISTRY_PATTERNS for path in root.glob(pattern) if path.is_file()
    ]
    # Versions are folders under the agent's root; the newest install wins.
    found.sort(key=lambda path: path.stat().st_mtime, reverse=True)
    return next((path for path in found if os.access(path, os.X_OK)), None)


def find_codex(data_dir: Path | None) -> tuple[Path | None, str]:
    """The binary to run, and where it came from (``path`` or ``registry``)."""
    on_path = find_cli("codex")
    if on_path:
        return on_path, "path"
    installed = registry_binary(data_dir)
    return (installed, "registry") if installed else (None, "")


def app_server_config(binary: Path, *, cwd: Path | None = None) -> AcpHarnessConfig:
    """How to start ``codex app-server`` for one connection."""
    return AcpHarnessConfig(
        name="Codex",
        command=str(binary),
        args=("app-server",),
        cwd=cwd,
        # Codex reads the user's own setup (``~/.codex``, PATH, keys).
        inherit_all_env=True,
    )
