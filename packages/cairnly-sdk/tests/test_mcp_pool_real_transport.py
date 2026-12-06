"""MCPConnectionPool health checks against a REAL MCP server.

``test_mcp_pool.py`` uses a ``FakeServer`` that stubs the session attribute
the pool reads. When pydantic-ai moved the live session from ``_client`` to
``_session_state.client``, every fake kept passing while every real ping
"failed" without being sent — and the health sweep tore down and rebuilt
each connection every second sweep. These tests pin the pool to real servers
(``MCPToolset``s built by ``cairnly_sdk.mcp.clients``, pinged through FastMCP's
client) so the next such move fails here instead.
"""

from __future__ import annotations

import sys
import textwrap
from pathlib import Path
from typing import Any

import pytest

from cairnly_sdk.mcp.clients import stdio_server
from cairnly_sdk.mcp.pool import MCPConnectionPool

_SERVER_SOURCE = textwrap.dedent(
    """
    from fastmcp import FastMCP

    app = FastMCP("ping-test")

    @app.tool
    def echo(text: str) -> str:
        return text

    app.run(show_banner=False, log_level="error")
    """
)


@pytest.fixture
def server_script(tmp_path: Path) -> Path:
    script = tmp_path / "ping_server.py"
    script.write_text(_SERVER_SOURCE, encoding="utf-8")
    return script


def _server(script: Path, **options: Any) -> Any:
    return stdio_server(sys.executable, [str(script)], timeout=30, **options)


@pytest.mark.asyncio
async def test_the_pool_pings_the_live_session_of_a_real_server(server_script: Path) -> None:
    pool = MCPConnectionPool()
    server = _server(server_script)

    assert await pool._ping(server, 5) is False  # not connected yet
    async with server:
        assert await pool._ping(server, 5) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_prefix", [None, "srv__"])
async def test_health_sweeps_keep_a_real_connection_alive(
    server_script: Path, tool_prefix: str | None
) -> None:
    events: list[tuple[str, str]] = []

    async def on_state(alias: str, state: str, error: str | None) -> None:
        events.append((alias, state))

    options = {"tool_prefix": tool_prefix} if tool_prefix else {}
    pool = MCPConnectionPool(on_state_change=on_state)
    try:
        await pool.connect("srv", _server(server_script, **options))
        # Two sweeps: the old bug declared the connection dead on the second.
        for _ in range(2):
            assert await pool.check_health(reconnect=False) == {"srv": True}
        assert pool.connected_aliases() == {"srv"}
        assert ("srv", "lost") not in events
    finally:
        await pool.close()
