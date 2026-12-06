"""Cairnly's own tools for ACP agents: one loopback MCP server, scoped per chat.

An ACP agent such as Qoder brings its own model and tools, but the desktop
browser tools, inline HTML pages (``show_html``/``preview_html``) and Cairnly's
skills are Cairnly's. T3 Code hands its agents the same kind of thing as an
authenticated MCP server; this is ours. ``session/new`` and ``session/load``
name it in ``mcpServers`` as an HTTP server called ``cairnly`` with a bearer token
minted for that chat, so the agent's calls arrive here tagged with the chat
they belong to, and are served by the same pydantic-ai toolsets a native Cairnly
run uses.

The endpoint is mounted outside the runtime's bearer-token dependency: the
agent process must never hold the runtime's token, which grants the whole API. A grant token reaches only this chat's tools and
dies with the chat's ACP connection.
"""

from __future__ import annotations

import contextlib
import secrets
import sys
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any

import structlog
from acp.schema import EnvVariable, HttpHeader, HttpMcpServer, McpServerStdio
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings

# The toolkit's names, kept importable from here for the ACP modules.
from local_runtime.acp.toolkit import QUIET_TOOLS, BridgeCall, CairnlyToolkit, tool_context

__all__ = [
    "QUIET_TOOLS",
    "TOOL_BRIDGE_PATH",
    "TOOL_BRIDGE_SERVER_NAME",
    "AcpToolBridge",
    "BridgeCall",
    "tool_context",
]

logger = structlog.get_logger(__name__)

# The name agents see; Qoder reports calls as ``mcp__cairnly__<tool>``.
TOOL_BRIDGE_SERVER_NAME = "cairnly"
TOOL_BRIDGE_PATH = "/api/acp/mcp"


class AcpToolBridge:
    """Mint per-chat grants and serve their tools over streamable HTTP."""

    def __init__(self, *, runtime_port: int | None) -> None:
        # Agents run on the runtime's machine, so they reach it on loopback.
        # Without a known port (an embedded app) no grant is offered.
        self.url = f"http://127.0.0.1:{runtime_port}{TOOL_BRIDGE_PATH}/" if runtime_port else None
        self._grants: dict[str, CairnlyToolkit] = {}
        self._server = Server(
            TOOL_BRIDGE_SERVER_NAME,
            on_list_tools=self._list_tools,
            on_call_tool=self._call_tool,
        )
        self._manager = StreamableHTTPSessionManager(
            app=self._server,
            stateless=True,
            json_response=True,
            security_settings=TransportSecuritySettings(
                enable_dns_rebinding_protection=True,
                allowed_hosts=["127.0.0.1:*", "localhost:*", "[::1]:*"],
                allowed_origins=["http://127.0.0.1:*", "http://localhost:*", "http://[::1]:*"],
            ),
        )
        self._running = False

    @contextlib.asynccontextmanager
    async def running(self) -> AsyncGenerator[None]:
        async with self._manager.run():
            self._running = True
            try:
                yield
            finally:
                self._running = False
                self._grants.clear()

    async def asgi(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return
        if not self._running:
            await self._refuse(send, 503, "Cairnly tools are not available")
            return
        headers = dict(scope.get("headers") or [])
        if self._token(headers.get(b"authorization", b"").decode("latin-1")) not in self._grants:
            await self._refuse(send, 401, "This Cairnly tools grant is not valid")
            return
        await self._manager.handle_request(scope, receive, send)

    @staticmethod
    async def _refuse(send: Any, status: int, message: str) -> None:
        body = types.JSONRPCError(
            jsonrpc="2.0", id=None, error=types.ErrorData(code=-32000, message=message)
        ).model_dump_json(by_alias=True, exclude_none=True)
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": body.encode()})

    @staticmethod
    def _token(header: str) -> str:
        scheme, _, token = header.partition(" ")
        return token if scheme.lower() == "bearer" else ""

    def grant(self, toolkit: CairnlyToolkit) -> HttpMcpServer | None:
        """The ``mcpServers`` entry giving one chat's agent these tools, if served."""
        url = self.url
        if not url or not self._running or not toolkit.toolsets:
            return None
        token = secrets.token_urlsafe(32)
        self._grants[token] = toolkit
        return HttpMcpServer(
            type="http",
            name=TOOL_BRIDGE_SERVER_NAME,
            url=url,
            headers=[HttpHeader(name="Authorization", value=f"Bearer {token}")],
        )

    @staticmethod
    def over_stdio(server: HttpMcpServer) -> McpServerStdio:
        """The same grant as a stdio server, for an agent without HTTP MCP.

        The agent runs ``stdio_relay.py`` with this interpreter; it relays to
        the same endpoint with the same token, so the grant is unchanged.
        """
        token = next(
            header.value.removeprefix("Bearer ")
            for header in server.headers
            if header.name == "Authorization"
        )
        return McpServerStdio(
            name=server.name,
            command=sys.executable,
            args=["-I", str(Path(__file__).with_name("stdio_relay.py"))],
            env=[
                EnvVariable(name="CAIRNLY_ACP_MCP_URL", value=server.url),
                EnvVariable(name="CAIRNLY_ACP_MCP_TOKEN", value=token),
            ],
        )

    def revoke(self, server: HttpMcpServer | None) -> None:
        if server is None:
            return
        for header in server.headers:
            if header.name == "Authorization":
                self._grants.pop(header.value.removeprefix("Bearer "), None)

    def _grant(self, ctx: Any) -> CairnlyToolkit:
        request = ctx.request
        header = request.headers.get("authorization", "") if request is not None else ""
        toolkit = self._grants.get(self._token(header))
        if toolkit is None:
            raise PermissionError("This Cairnly tools grant is not valid")
        return toolkit

    async def _list_tools(self, ctx: Any, params: Any) -> types.ListToolsResult:
        specs = await self._grant(ctx).specs()
        return types.ListToolsResult(
            tools=[
                types.Tool(
                    name=spec.name,
                    description=spec.description or None,
                    input_schema=spec.input_schema,
                )
                for spec in specs
            ]
        )

    async def _call_tool(
        self, ctx: Any, params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        outcome = await self._grant(ctx).call(params.name, params.arguments)
        return types.CallToolResult(content=outcome.content, is_error=outcome.is_error)
