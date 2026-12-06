from __future__ import annotations

import httpx2
from local_runtime.mcp.defaults import (
    MR_HUB_SERVER_ID,
    RUNTIME_DEFAULT_MCP_SERVERS,
    RuntimeDefaultMCPServer,
    build_runtime_default_mcp_capabilities,
    resolve_mr_hub_mcp_url,
)
from pydantic_ai import Agent
from pydantic_ai.messages import ToolReturnPart
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset


def test_resolve_mr_hub_mcp_url_uses_gateway(monkeypatch) -> None:
    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.setenv(
        "RUNTIME_API_GATEWAY_URL",
        "https://cairnly-gateway-dev.example.com",
    )
    assert (
        resolve_mr_hub_mcp_url("http://127.0.0.1:8003/mcp")
        == "https://cairnly-gateway-dev.example.com/mr-hub/mcp"
    )


def test_resolve_mr_hub_mcp_url_honors_explicit_override(monkeypatch) -> None:
    monkeypatch.setenv("MR_HUB_MCP_URL", "http://localhost:9999/mcp")
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "https://gateway.example.test")
    assert resolve_mr_hub_mcp_url("http://127.0.0.1:8003/mcp") == "http://localhost:9999/mcp"


def test_resolve_mr_hub_mcp_url_falls_back_to_localhost(monkeypatch) -> None:
    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.delenv("RUNTIME_API_GATEWAY_URL", raising=False)
    monkeypatch.delenv("API_GATEWAY_URL", raising=False)

    class _Settings:
        api_gateway_url = None

    monkeypatch.setattr(
        "local_runtime.settings.get_settings",
        lambda: _Settings(),
    )
    assert (
        resolve_mr_hub_mcp_url("http://127.0.0.1:8003/mcp")
        == "http://127.0.0.1:8003/mcp"
    )


def test_opt_in_mcp_servers_are_disabled_for_general_chat(monkeypatch) -> None:
    monkeypatch.delenv("RUNTIME_API_GATEWAY_URL", raising=False)
    monkeypatch.delenv("API_GATEWAY_URL", raising=False)
    # Only MR Hub is in the built-in MCP catalog, and it requires an
    # explicit per-chat opt-in.
    assert [server.server_id for server in RUNTIME_DEFAULT_MCP_SERVERS] == [MR_HUB_SERVER_ID]
    mr_hub = RUNTIME_DEFAULT_MCP_SERVERS[0]
    assert mr_hub.enabled_by_default is False

    capabilities = build_runtime_default_mcp_capabilities(
        authenticated_cairnly_user={"id": "user-1"},
    )
    assert capabilities == []


def test_opt_in_mcp_servers_enable_for_mr_hub_chat(monkeypatch) -> None:
    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.setenv(
        "RUNTIME_API_GATEWAY_URL",
        "https://cairnly-gateway-dev.example.com",
    )
    capabilities = build_runtime_default_mcp_capabilities(
        authenticated_cairnly_user={
            "id": "user-1",
            "_cairnly_access_token": "session-token",
        },
        enabled_server_ids={MR_HUB_SERVER_ID},
    )
    server_ids = [server_id for server_id, _, _ in capabilities]
    assert MR_HUB_SERVER_ID in server_ids
    mr_hub_toolset = next(
        toolset for server_id, toolset, _ in capabilities if server_id == MR_HUB_SERVER_ID
    )
    # The agent sees the prefixed view; the hook lives on the toolset it wraps.
    assert mr_hub_toolset.wrapped.process_tool_call is not None


def _mr_hub() -> RuntimeDefaultMCPServer:
    return next(
        server for server in RUNTIME_DEFAULT_MCP_SERVERS if server.server_id == MR_HUB_SERVER_ID
    )


def test_mr_hub_tools_are_named_as_the_mr_hub_prompts_name_them() -> None:
    """The desktop's MR Hub prompts tell the model to call `mr_hub__<tool>`.
    The prefix used to be `mr_hub__`, which pydantic-ai's `_` joiner turned
    into `mr_hub___<tool>`: names no prompt used."""
    server = FunctionToolset()

    @server.tool_plain
    def list_merge_requests(state: str) -> str:
        return f"listed {state}"

    result = Agent(TestModel(), toolsets=[_mr_hub().for_agent(server)]).run_sync("list")

    called = {
        part.tool_name
        for message in result.all_messages()
        for part in message.parts
        if isinstance(part, ToolReturnPart)
    }
    assert called == {"mr_hub__list_merge_requests"}


def test_mr_hub_gateway_toolset_is_built_without_a_request(monkeypatch) -> None:
    """Building MR Hub's toolset sends nothing. It used to POST a blocking
    ``initialize`` probe from the event loop (stalling every chat for up to
    3 s, and leaving a session open on MR Hub); the defaults pool's connect
    is what finds out whether the gateway serves the session."""
    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "http://cairnly-gateway.example.com")

    def no_requests(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("building the MR Hub toolset must not send a request")

    monkeypatch.setattr(httpx2.Client, "send", no_requests)
    monkeypatch.setattr(httpx2.AsyncClient, "send", no_requests)
    built: list[dict[str, object]] = []

    def capture_build_server(self: RuntimeDefaultMCPServer, **kwargs: object) -> object:
        built.append(kwargs)
        return object()

    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", capture_build_server)

    toolset = _mr_hub().build_toolset(
        authenticated_cairnly_user={"id": "user-1", "_cairnly_access_token": "session-token"},
        enabled_server_ids={MR_HUB_SERVER_ID},
    )

    assert toolset is not None
    assert built[0]["url"] == "http://cairnly-gateway.example.com/mr-hub/mcp"
    assert built[0]["headers"]["Authorization"] == "Bearer session-token"


def test_mr_hub_gateway_without_a_cairnly_token_is_skipped(monkeypatch) -> None:
    monkeypatch.delenv("MR_HUB_MCP_URL", raising=False)
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "https://cairnly-gateway-dev.example.com")

    toolset = _mr_hub().build_toolset(
        authenticated_cairnly_user={"id": "user-1"},
        enabled_server_ids={MR_HUB_SERVER_ID},
    )

    assert toolset is None
