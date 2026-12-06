"""An MCP server whose HTTP session died: releasing it must not raise, and
re-entering it must not serve the dead session's tool list.

FastMCP 4 re-raises a dead session's transport error from its disconnect,
and ``MCPToolset.__aexit__`` lets it out before resetting its per-session
state. These run a real HTTP server, kill it, and bring it back with a
different tool, the way the runtime's connection registry revives one.
"""

from __future__ import annotations

import asyncio
import contextlib
import socket
import subprocess
import sys
import textwrap
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from cairnly_sdk.mcp.clients import streamable_http_server

_SERVER_SOURCE = textwrap.dedent(
    """
    import sys
    from fastmcp import FastMCP

    port, tool = int(sys.argv[1]), sys.argv[2]
    app = FastMCP("session-safe-test")
    app.tool(lambda: tool, name=tool)
    app.run(transport="http", host="127.0.0.1", port=port, show_banner=False, log_level="error")
    """
)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class _Server:
    def __init__(self, script: Path) -> None:
        self.script = script
        self.port = _free_port()
        self.proc: subprocess.Popen[bytes] | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/mcp"

    def start(self, tool: str) -> None:
        self.proc = subprocess.Popen([sys.executable, str(self.script), str(self.port), tool])
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.5).close()
                return
            except OSError:
                time.sleep(0.2)
        raise RuntimeError("MCP test server did not start")

    def kill(self) -> None:
        if self.proc is not None:
            self.proc.kill()
            self.proc.wait()
            self.proc = None


@pytest.fixture
def http_server(tmp_path: Path) -> Iterator[_Server]:
    script = tmp_path / "server.py"
    script.write_text(_SERVER_SOURCE, encoding="utf-8")
    server = _Server(script)
    try:
        yield server
    finally:
        server.kill()


async def _kill_session(toolset: Any, server: _Server) -> None:
    """Kill the server and wait for the session's task to die of it, which is
    what makes FastMCP re-raise the transport error on disconnect."""
    server.kill()
    # The failed ping (MCP SDK 1 and 2 name its error differently) is what
    # ends the session; the task's own error is checked below.
    with contextlib.suppress(Exception):
        await asyncio.wait_for(toolset.client.ping(), 10)
    session_task = toolset.client._session_state.session_task  # FastMCP's runner
    await asyncio.wait_for(asyncio.wait({session_task}), 10)
    assert session_task.exception() is not None


@pytest.mark.asyncio
async def test_a_revived_server_serves_its_new_tools(http_server: _Server) -> None:
    http_server.start("alpha")
    toolset = streamable_http_server(http_server.url, timeout=30)

    await toolset.__aenter__()
    assert [tool.name for tool in await toolset.list_tools()] == ["alpha"]
    await _kill_session(toolset, http_server)
    assert await toolset.__aexit__(None, None, None) is None  # logged, not raised

    http_server.start("beta")
    async with toolset:
        assert [tool.name for tool in await toolset.list_tools()] == ["beta"]


@pytest.mark.asyncio
async def test_the_last_holder_of_a_dead_session_leaves_cleanly(http_server: _Server) -> None:
    http_server.start("alpha")
    toolset = streamable_http_server(http_server.url, timeout=30)

    await toolset.__aenter__()  # a pool's hold
    await toolset.__aenter__()  # an agent run
    assert [tool.name for tool in await toolset.list_tools()] == ["alpha"]
    await _kill_session(toolset, http_server)
    await toolset.__aexit__(None, None, None)  # the pool lets go first
    assert await toolset.__aexit__(None, None, None) is None  # the run is last
    assert not toolset.is_running

    with pytest.raises(ValueError, match="more times than"):
        await toolset.__aexit__(None, None, None)  # an unbalanced exit still raises
