"""MCP stdio servers must resolve commands against the user's PATH.

PyApp prepends the packaged interpreter's directory to the daemon's PATH, so a
server configured as ``python``/``python3`` would otherwise start the runtime's
own interpreter instead of the user's.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest
from fastmcp.client.transports import StdioTransport
from local_runtime.mcp.config import load_mcp_config_from_dict


@pytest.fixture
def packaged_path(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> tuple[str, Path]:
    """Daemon PATH as PyApp leaves it: runtime bin dir first, user's python after."""
    runtime_bin = os.path.dirname(sys.executable)
    user_bin = tmp_path / "user-bin"
    user_bin.mkdir()
    name = "cairnly-probe-python.exe" if sys.platform == "win32" else "cairnly-probe-python"
    user_python = user_bin / name
    user_python.write_text("", encoding="utf-8")
    user_python.chmod(0o755)
    monkeypatch.setenv("PYAPP", "1")
    monkeypatch.setenv("PATH", os.pathsep.join([runtime_bin, str(user_bin)]))
    return runtime_bin, user_python


def _stdio_server(entry: dict) -> StdioTransport:
    parsed = load_mcp_config_from_dict({"mcpServers": {"probe": entry}})
    transport = parsed.servers["probe"].client.transport
    assert isinstance(transport, StdioTransport)
    return transport


def test_packaged_stdio_server_gets_the_user_path(packaged_path) -> None:
    runtime_bin, user_python = packaged_path
    server = _stdio_server({"command": "cairnly-probe-python", "args": ["server.py"]})

    assert runtime_bin not in server.env["PATH"].split(os.pathsep)
    assert Path(server.command) == user_python


def test_explicit_config_path_wins(packaged_path) -> None:
    server = _stdio_server({"command": "cairnly-probe-python", "args": [], "env": {"PATH": "/explicit/bin"}})
    assert server.env["PATH"] == "/explicit/bin"


def test_absolute_command_is_left_alone(packaged_path) -> None:
    runtime_bin, _ = packaged_path
    absolute = os.path.join(runtime_bin, "tool")
    assert _stdio_server({"command": absolute, "args": []}).command == absolute


def test_source_checkout_leaves_stdio_servers_untouched(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PYAPP", raising=False)
    server = _stdio_server({"command": "cairnly-probe-python", "args": []})
    assert server.command == "cairnly-probe-python"
    assert server.env is None
