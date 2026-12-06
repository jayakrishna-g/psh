"""Hidden desktop-owned MCP server: endpoint, wire protocol, transport, connections.

The desktop app runs an MCP host (browser tools driving its embedded
WebContentsView surfaces) and hands the runtime its URL + token — through the
environment when the desktop spawns the runtime, or through
``POST /api/desktop-mcp/config`` in dev-attach mode, where the runtime is
already up before the desktop's host exists.

It is deliberately NOT a workspace's local ``.mcp.json`` server and never
appears in the editable catalog: it is a *host* capability, scoped to the user's
desktop rather than to any one workspace. So :class:`DesktopMcpHost` lives on the
global MCP service, while each chat owns its own connection
(:class:`DesktopChatToolset`) — the routing context in the headers is per chat,
so connections are never shared and need no pool.

The awkward part is that the desktop's endpoint ROTATES: every launch picks a
fresh ephemeral port AND a fresh token. Two facts in the stack make that hard to
absorb naively:

* An MCP toolset reads its ``url``/``headers`` only when it is first entered;
  re-entering an already-entered toolset is a documented no-op, so a live
  transport cannot be re-pointed by mutating it.
* The MCP client POSTs from a background task spawned at connect time
  (``tg.start_soon(transport.post_writer, ...)``), so a contextvar set later —
  per turn, say — never reaches the request.

The way out is to resolve the endpoint *inside the HTTP layer*, per request, from
shared state that both of those tasks can see: :class:`DesktopMcpEndpoint` holds
the current address+token and :class:`DesktopRetargetingTransport` applies it to
every outgoing request. A desktop restart then becomes a non-event — no
reconnect, no eviction, no agent rebuild.

This is only safe because the desktop host is stateless: ``sessionIdGenerator``
is undefined, it builds a fresh ``McpServer`` per POST, and it 405s GET/DELETE —
so there is no session and no SSE stream bound to the old endpoint.
"""

from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass, replace
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx2
import structlog
from local_runtime.network.http import make_http_client, runtime_transport
from pydantic_ai.toolsets import AbstractToolset
from cairnly_sdk.core.errors import describe_exception

logger = structlog.get_logger(__name__)

DESKTOP_MCP_SERVER_ID = "desktop_mcp"
DESKTOP_MCP_URL_ENV = "CAIRNLY_DESKTOP_MCP_URL"
DESKTOP_MCP_TOKEN_ENV = "CAIRNLY_DESKTOP_MCP_TOKEN"

# The host is on loopback, but one tool call can drive a real browser (navigate,
# wait-for-text), so allow a generous per-call budget while still bounding a
# wedged host.
DESKTOP_MCP_TIMEOUT_SECONDS = 30.0

# A chat build must never stall on a wedged desktop; failure degrades to "no
# browser tools", retried on the chat's next build.
DESKTOP_MCP_CONNECT_TIMEOUT_SECONDS = 10.0

# How long a chat keeps a dead session after failing to replace it, so a
# desktop that stays down doesn't cost every run start a connect attempt.
DESKTOP_MCP_REPLACE_BACKOFF_SECONDS = 30.0


@dataclass(frozen=True, slots=True)
class DesktopMcpConnection:
    """Where the desktop's MCP host lives, and the token that reaches it.

    Both rotate together — a connection is only valid for one run of the app.
    """

    url: str
    token: str


def desktop_connection_from_env() -> DesktopMcpConnection | None:
    """The connection the desktop injected when it spawned this runtime.

    Absent in dev-attach mode (the runtime predates the desktop's host), where it
    arrives later over ``/api/desktop-mcp/config``.
    """
    url = _normalized(os.environ.get(DESKTOP_MCP_URL_ENV))
    token = _normalized(os.environ.get(DESKTOP_MCP_TOKEN_ENV))
    if not url or not token:
        return None
    return DesktopMcpConnection(url=url, token=token)


class DesktopMcpEndpoint:
    """The desktop host's current address + token, swapped atomically.

    Deliberately NOT baked into any transport: it is read on every request (see
    :class:`DesktopRetargetingTransport`), which is what lets connections that
    are already live survive the desktop relaunching on a new port.
    """

    def __init__(self, connection: DesktopMcpConnection | None = None) -> None:
        self._connection = (
            connection if connection is not None else desktop_connection_from_env()
        )

    @property
    def configured(self) -> bool:
        """False until the desktop tells us where its host is."""
        return self._connection is not None

    def get(self) -> DesktopMcpConnection | None:
        return self._connection

    def set(self, *, url: str, token: str) -> bool:
        """Point at a (possibly new) desktop host. True when it actually changed.

        A plain attribute swap: nothing needs tearing down, because no live
        transport holds the old value — they all re-read it on their next request.
        """
        normalized_url = url.strip()
        normalized_token = token.strip()
        if not normalized_url:
            raise ValueError("Desktop MCP URL is required")
        if not normalized_token:
            raise ValueError("Desktop MCP token is required")
        nxt = DesktopMcpConnection(url=normalized_url, token=normalized_token)
        if self._connection == nxt:
            return False
        self._connection = nxt
        return True


class DesktopRetargetingTransport(httpx2.AsyncBaseTransport):
    """Sends every request to wherever the desktop lives *right now*.

    Rewrites the target URL and injects the bearer token per request, so neither
    is ever frozen into a connection. This runs inside the MCP client's
    background POST task, which is exactly where the request is dispatched — the
    one place that can see state updated after connect time.
    """

    def __init__(
        self,
        endpoint: DesktopMcpEndpoint,
        *,
        inner: httpx2.AsyncBaseTransport | None = None,
    ) -> None:
        self._endpoint = endpoint
        self._inner = inner if inner is not None else runtime_transport()

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        connection = self._endpoint.get()
        if connection is None:
            # The desktop detached. Fail as a connect error so the MCP client
            # surfaces a normal tool error rather than hanging.
            raise httpx2.ConnectError(
                "No desktop MCP host is attached.", request=request
            )
        request.url = httpx2.URL(connection.url)
        request.headers["Authorization"] = f"Bearer {connection.token}"
        # httpx2 derives Host from the URL at build time, so retargeting to a new
        # port must refresh it or the request carries the old authority.
        request.headers["Host"] = request.url.netloc.decode("ascii")
        return await self._inner.handle_async_request(request)

    async def aclose(self) -> None:
        await self._inner.aclose()


def build_desktop_toolset(
    endpoint: DesktopMcpEndpoint,
    *,
    workspace_id: str | None,
    chat_id: str | None,
) -> Any:
    """An ``MCPToolset`` for ONE chat.

    Only the routing context is baked in (it is fixed for the life of a chat);
    the endpoint and token stay dynamic — every session's client goes through
    :class:`DesktopRetargetingTransport`.
    """
    from fastmcp.client.transports import StreamableHttpTransport
    from local_runtime.mcp.toolset import runtime_mcp_toolset

    connection = endpoint.get()
    if connection is None:
        raise RuntimeError("No desktop MCP host is attached.")

    transport = StreamableHttpTransport(
        # Retargeted per request; this is only the address of the first connect.
        connection.url,
        headers=desktop_context_headers(workspace_id=workspace_id, chat_id=chat_id),
        httpx_client_factory=_desktop_client_factory(endpoint),
    )
    # The per-call budget bounds a wedged host: it is the session read timeout.
    return runtime_mcp_toolset(
        transport,
        id=DESKTOP_MCP_SERVER_ID,
        init_timeout=DESKTOP_MCP_TIMEOUT_SECONDS,
        read_timeout=DESKTOP_MCP_TIMEOUT_SECONDS,
        max_retries=1,
    )


def _desktop_client_factory(endpoint: DesktopMcpEndpoint) -> Any:
    """A FastMCP ``httpx_client_factory``: a fresh retargeting client per session
    (FastMCP closes it when the session ends)."""

    def factory(
        *,
        headers: dict[str, str] | None = None,
        timeout: httpx2.Timeout | None = None,
        auth: httpx2.Auth | None = None,
        follow_redirects: bool = True,
        **_: Any,
    ) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(
            timeout=timeout if timeout is not None else httpx2.Timeout(DESKTOP_MCP_TIMEOUT_SECONDS),
            transport=DesktopRetargetingTransport(endpoint),
            headers=headers,
            auth=auth,
            follow_redirects=follow_redirects,
        )

    return factory


async def cancel_desktop_operations(
    endpoint: DesktopMcpEndpoint,
    *,
    workspace_id: str | None = None,
    chat_id: str | None = None,
    timeout: float = 2.0,
) -> bool:
    """Ask the host to abort this chat's in-flight tool calls (user pressed stop).

    Best-effort: a desktop that has gone away must not fail the stop path.
    """
    connection = endpoint.get()
    if connection is None:
        return False
    headers = {
        "Authorization": f"Bearer {connection.token}",
        **desktop_context_headers(workspace_id=workspace_id, chat_id=chat_id),
    }
    try:
        async with make_http_client(timeout=timeout) as client:
            response = await client.post(cancel_url(connection.url), headers=headers)
            response.raise_for_status()
        return True
    except Exception as exc:
        logger.warning(
            "desktop_mcp_cancel_failed",
            error=str(exc),
            chat_id=chat_id,
            workspace_id=workspace_id,
        )
        return False


def desktop_context_headers(
    *,
    workspace_id: str | None,
    chat_id: str | None,
) -> dict[str, str]:
    """The chat this connection speaks for.

    The desktop routes ``browser_open_tab`` to this chat's dock pane and scopes
    ``browser_list_tabs``/cancellation to it. Injected by the runtime and never
    model-supplied: as a tool argument the model could name another chat and
    drive its browser.
    """
    headers: dict[str, str] = {}
    if workspace_id:
        headers["X-Cairnly-Workspace-Id"] = workspace_id
    if chat_id:
        headers["X-Cairnly-Chat-Id"] = chat_id
    return headers


def cancel_url(url: str) -> str:
    parsed = urlsplit(url)
    path = f"{parsed.path.rstrip('/')}/cancel"
    return urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))


def _normalized(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


@dataclass(frozen=True, slots=True)
class AcquiredDesktopToolset:
    server_id: str
    toolset: DesktopSessionToolset  # what the chat's agent holds
    instructions: str | None


class DesktopMcpHost:
    """The desktop's MCP host as the runtime sees it: where it lives right now,
    how to stop a chat's calls on it, and per-chat connections to it."""

    def __init__(self, *, endpoint: DesktopMcpEndpoint | None = None) -> None:
        # Seeded from the environment the desktop spawned us with; dev-attach
        # mode installs one later via `set_connection`.
        self.endpoint = endpoint if endpoint is not None else DesktopMcpEndpoint()
        self._closed = False

    @property
    def configured(self) -> bool:
        """False until the desktop tells us where its host is."""
        return self.endpoint.configured

    @property
    def available(self) -> bool:
        return self.endpoint.configured and not self._closed

    @property
    def connection(self) -> DesktopMcpConnection | None:
        return self.endpoint.get()

    def set_connection(self, *, url: str, token: str) -> bool:
        """Point at a (possibly new) desktop host. True when it actually changed.

        Nothing is torn down and no agent is invalidated: live connections read
        the endpoint per request, so they retarget themselves on their next call.
        """
        return self.endpoint.set(url=url, token=token)

    def for_chat(self, chat_id: str | None) -> DesktopChatToolset:
        return DesktopChatToolset(self, chat_id=chat_id)

    async def cancel_operations(
        self,
        *,
        workspace_id: str | None = None,
        chat_id: str | None = None,
        timeout: float = 2.0,
    ) -> bool:
        """Abort this chat's in-flight desktop tool calls (user pressed stop).
        False when the desktop never handed us a connection."""
        return await cancel_desktop_operations(
            self.endpoint,
            workspace_id=workspace_id,
            chat_id=chat_id,
            timeout=timeout,
        )

    async def close(self) -> None:
        """Stop handing out connections. Chats close their own on shutdown."""
        self._closed = True


class DesktopChatToolset:
    """One chat's connection to the desktop host.

    Owned by the chat's runtime builder and reused across that chat's rebuilds;
    :meth:`close` releases it when the chat agent closes (LRU eviction, idle
    sweep, archive, shutdown). The session is held entered so runs reuse it and
    its cached tool list, and the endpoint is resolved per request, so a desktop
    restart needs no reconnect here. A session that died is replaced when the
    next run starts (see :meth:`live_session`).
    """

    def __init__(self, host: DesktopMcpHost, *, chat_id: str | None) -> None:
        self._host = host
        self._chat_id = chat_id
        self._lock = asyncio.Lock()
        self._workspace_id: str | None = None
        self._server: Any | None = None
        self._replace_after = 0.0
        self._toolset = DesktopSessionToolset(self)

    @property
    def session(self) -> Any | None:
        """The held session (an entered ``MCPToolset``), if any."""
        return self._server

    async def acquire(self, *, workspace_id: str | None) -> AcquiredDesktopToolset | None:
        """The chat's toolset, connecting on first use. NEVER raises: a desktop
        that cannot be reached degrades to "no browser tools", retried on the
        next build."""
        async with self._lock:
            if self._server is not None and self._workspace_id == workspace_id:
                return self._acquired()
            # The routing context is baked into the headers: a chat that moved
            # workspace needs a fresh connection.
            await self._release()
            server = await self._connect(workspace_id)
            if server is None:
                return None
            self._server, self._workspace_id = server, workspace_id
            self._replace_after = 0.0
            return self._acquired()

    async def live_session(self) -> Any | None:
        """The session a starting run should enter, replacing it if it died.

        Holding the session means pydantic-ai never restarts it, and a transport
        error ends a FastMCP session (the desktop relaunching mid-call, a 401,
        the host briefly unreachable): every later call fails with "Client is
        not connected". If the replacement fails too, the dead session stays
        held, so the run sees failing calls instead of failing to start, and a
        run after the backoff tries again.
        """
        async with self._lock:
            server = self._server
            if server is None or server.client.is_connected():
                return server
            if time.monotonic() < self._replace_after:
                return server
            logger.info("desktop_mcp_session_lost", chat_id=self._chat_id)
            replacement = await self._connect(self._workspace_id)
            if replacement is None:
                self._replace_after = time.monotonic() + DESKTOP_MCP_REPLACE_BACKOFF_SECONDS
                return server
            self._server = replacement
            await self._exit(server)
            return replacement

    async def close(self) -> None:
        async with self._lock:
            await self._release()

    async def _connect(self, workspace_id: str | None) -> Any | None:
        """A new entered session, or None when the desktop cannot be reached."""
        if not self._host.available:
            return None
        try:
            server = build_desktop_toolset(
                self._host.endpoint,
                workspace_id=workspace_id,
                chat_id=self._chat_id,
            )
        except Exception as exc:
            logger.warning(
                "desktop_mcp_connect_failed",
                error=describe_exception(exc),
                chat_id=self._chat_id,
            )
            return None
        try:
            await asyncio.wait_for(server.__aenter__(), DESKTOP_MCP_CONNECT_TIMEOUT_SECONDS)
        except Exception as exc:
            # `str(exc)` on the anyio group that wraps a connect failure is
            # "unhandled errors in a TaskGroup (1 sub-exception)" -- see #301,
            # where that was the only thing ever logged and the cause stayed
            # invisible through hours of retries.
            logger.warning(
                "desktop_mcp_connect_failed",
                error=describe_exception(exc),
                error_type=type(exc).__name__,
                chat_id=self._chat_id,
                exc_info=True,
            )
            return None
        return server

    async def _release(self) -> None:
        server = self._server
        self._server = self._workspace_id = None
        if server is not None:
            await self._exit(server)

    async def _exit(self, server: Any) -> None:
        try:
            await server.__aexit__(None, None, None)
        except Exception:
            logger.debug("desktop_mcp_release_failed", chat_id=self._chat_id, exc_info=True)

    def _acquired(self) -> AcquiredDesktopToolset:
        return AcquiredDesktopToolset(
            server_id=DESKTOP_MCP_SERVER_ID, toolset=self._toolset, instructions=None
        )


class DesktopSessionToolset(AbstractToolset[Any]):
    """The desktop toolset a chat's agent holds: always the chat's current session.

    The agent keeps this object across runs while the session behind it may be
    replaced, so a dead session is fixed without rebuilding the agent. It is
    replaced only while no run is inside, so every run exits the session it
    entered.
    """

    def __init__(self, owner: DesktopChatToolset) -> None:
        self._owner = owner
        self._enter_lock = asyncio.Lock()
        self._in_use: Any | None = None
        self._runs = 0

    @property
    def id(self) -> str | None:
        return DESKTOP_MCP_SERVER_ID

    @property
    def session(self) -> Any | None:
        """The chat's current session."""
        return self._owner.session

    async def __aenter__(self) -> DesktopSessionToolset:
        async with self._enter_lock:
            session = self._in_use if self._runs else await self._owner.live_session()
            if session is not None:
                await session.__aenter__()
            self._in_use = session
            self._runs += 1
        return self

    async def __aexit__(self, *args: Any) -> bool | None:
        async with self._enter_lock:
            session = self._in_use
            self._runs -= 1
            if not self._runs:
                self._in_use = None
        if session is None:
            return None
        return await session.__aexit__(*args)

    async def get_tools(self, ctx: Any) -> dict[str, Any]:
        session = self._current()
        if session is None:
            return {}
        tools = await session.get_tools(ctx)
        return {name: replace(tool, toolset=self) for name, tool in tools.items()}

    async def call_tool(self, name: str, tool_args: dict[str, Any], ctx: Any, tool: Any) -> Any:
        session = self._current()
        if session is None:
            raise RuntimeError("The desktop MCP host is not connected.")
        return await session.call_tool(name, tool_args, ctx, tool)

    async def direct_call_tool(
        self, name: str, args: dict[str, Any], *, metadata: dict[str, Any] | None = None
    ) -> Any:
        """Call a desktop tool the model does not see, on the chat's current session.

        `view_artifact` reaches the hidden `artifact_render` tool this way
        (`DesktopArtifactRenderer`), holding this toolset like the agent does.
        """
        session = self._current()
        if session is None:
            raise RuntimeError("The desktop MCP host is not connected.")
        return await session.direct_call_tool(name, args, metadata=metadata)

    async def get_instructions(self, ctx: Any) -> Any:
        session = self._current()
        return await session.get_instructions(ctx) if session is not None else None

    def _current(self) -> Any | None:
        return self._in_use if self._runs else self._owner.session
