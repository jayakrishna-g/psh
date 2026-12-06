"""Direct ``mcp.json`` entries become ``MCPToolset``s with pydantic-ai 1.x's
leniency: keys that are not server options are ignored, not fatal."""

from __future__ import annotations

import pytest

from cairnly_sdk.mcp.clients import server_from_entry, streamable_http_server, unwrap
from cairnly_sdk.mcp.config import load_mcp_config_from_dict

pytest.importorskip("pydantic_ai.mcp")


def test_editor_keys_do_not_fail_the_config() -> None:
    parsed = load_mcp_config_from_dict(
        {
            "mcpServers": {
                "local": {
                    "command": "echo",
                    "args": [],
                    "description": "a tool",
                    "disabled": False,
                    "headers": {"x": "y"},  # stdio has no headers
                },
                "remote": {
                    "type": "http",
                    "url": "http://localhost:9/mcp",
                    "headers": {"Authorization": "Bearer t"},
                    "env": {"A": "B"},  # nor does HTTP have an env
                    "autoApprove": ["search"],
                },
            }
        }
    )
    servers = parsed.direct_server_config.mcp_servers
    assert set(servers) == {"local", "remote"}
    transport = unwrap(servers["remote"]).client.transport
    assert transport.headers == {"Authorization": "Bearer t"}


def test_server_options_still_apply() -> None:
    server = server_from_entry(
        {"url": "http://localhost:9/mcp", "timeout": 12, "tool_prefix": "srv", "max_retries": 3}
    )
    toolset = unwrap(server)
    assert server is not toolset  # prefixed
    assert toolset.max_retries == 3


def test_tools_get_one_retry_of_their_own_by_default() -> None:
    # 1.x's default: MCPToolset's None would inherit the agent's tool budget,
    # which is 0 for some agents, so the first tool error would end the run.
    assert unwrap(streamable_http_server("http://localhost:9/mcp")).max_retries == 1
