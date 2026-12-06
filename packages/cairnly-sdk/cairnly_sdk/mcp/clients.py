"""MCP servers for agents: pydantic-ai's ``MCPToolset`` on a FastMCP transport.

Callers and ``mcp.json`` entries pass the options pydantic-ai 1.x's
``MCPServer*`` classes took; they map as follows:

* ``timeout`` (the session init budget) becomes ``init_timeout``;
  ``read_timeout``, ``max_retries``, ``process_tool_call``, ``id`` and
  ``log_level`` keep their names.
* ``tool_prefix`` becomes ``.prefixed(tool_prefix)``, which names tools
  ``f"{tool_prefix}_{name}"`` and hands ``process_tool_call`` the
  unprefixed name, as 1.x did.
* ``http_client`` is not used: FastMCP builds a fresh client per session
  (following redirects, like the clients callers pass) and closes it when the
  session ends, so a shared client would be closed after the first session
  and every reconnect would fail. ``headers`` go to the transport.
"""

from __future__ import annotations

import functools
from typing import Any

import structlog

from cairnly_sdk.core.errors import describe_exception

logger = structlog.get_logger(__name__)

# Server options from pydantic-ai 1.x that MCPToolset names differently.
_RENAMED = {"timeout": "init_timeout"}

# What MCPToolset.__aexit__ resets once its last holder leaves (pydantic-ai 2).
_SESSION_STATE = (
    "_exit_stack",
    "_server_info",
    "_server_capabilities",
    "_instructions",
    "_cached_tools",
    "_cached_resources",
    "_cached_prompts",
)


def streamable_http_server(url: str, **options: Any) -> Any:
    """An MCP server on the Streamable HTTP transport at ``url``."""
    from fastmcp.client.transports import StreamableHttpTransport

    return _toolset(StreamableHttpTransport(url, headers=options.pop("headers", None)), options)


def sse_server(url: str, **options: Any) -> Any:
    """An MCP server on the (legacy) SSE transport at ``url``."""
    from fastmcp.client.transports import SSETransport

    return _toolset(SSETransport(url, headers=options.pop("headers", None)), options)


def stdio_server(
    command: str,
    args: list[str] | None = None,
    *,
    env: dict[str, str] | None = None,
    cwd: str | None = None,
    **options: Any,
) -> Any:
    """An MCP server run as a stdio child process."""
    from fastmcp.client.transports import StdioTransport

    # keep_alive=False: the child exits with the session; FastMCP's default
    # would leave it running after the server is released.
    transport = StdioTransport(
        command=command, args=list(args or []), env=env, cwd=cwd, keep_alive=False
    )
    return _toolset(transport, options)


def server_from_entry(entry: dict[str, Any]) -> Any:
    """An MCP server for one direct ``mcp.json`` entry."""
    entry = dict(entry)
    if "command" in entry:
        return stdio_server(
            entry.pop("command"),
            entry.pop("args", None),
            env=entry.pop("env", None),
            cwd=entry.pop("cwd", None),
            **_server_options(entry),
        )
    url = entry.pop("url")
    build = sse_server if url.rstrip("/").endswith("/sse") else streamable_http_server
    return build(url, headers=entry.pop("headers", None), **_server_options(entry))


# Keys an mcp.json entry carries that are not server options.
_ENTRY_KEYS = frozenset({"type", "transport", "required"})


def _server_options(entry: dict[str, Any]) -> dict[str, Any]:
    """The server options among an entry's remaining keys.

    Anything else (an editor's ``description``, ``disabled`` or
    ``autoApprove``, ``env`` on a URL entry, ``headers`` on a stdio one) is
    logged and ignored, as pydantic-ai 1.x's config did: passed on, it would
    fail the whole ``mcp.json``.
    """
    known = _server_option_names()
    ignored = sorted(key for key in entry if key not in known and key not in _ENTRY_KEYS)
    if ignored:
        logger.warning("Ignoring unsupported MCP server options", options=ignored)
    return {key: value for key, value in entry.items() if key in known}


@functools.cache
def _server_option_names() -> frozenset[str]:
    import inspect

    params = inspect.signature(toolset_class().__init__).parameters
    # The transport is built here, so MCPToolset's own client and HTTP
    # settings don't apply (headers go to the transport above).
    transport_owned = {"self", "client", "headers", "auth", "verify", "http_client"}
    return frozenset(params.keys() - transport_owned) | {"tool_prefix", *_RENAMED}


@functools.cache
def toolset_class() -> type[Any]:
    """pydantic-ai's ``MCPToolset``, safe to re-enter after its session died.

    FastMCP 4 re-raises a dead session's transport error when its client
    disconnects (an HTTP server that went away; stdio children exit cleanly).
    ``MCPToolset.__aexit__`` lets that out after dropping the last reference
    but before resetting the session's state, so:

    * the last holder to leave raises -- often an agent run whose reply had
      already streamed, which pydantic-ai then fails;
    * the next enter opens a new session that keeps the old one's server info
      and cached tool, resource and prompt lists, so a server that came back
      with different tools goes on offering the old ones.

    This subclass logs the teardown error instead and starts every first
    enter from a clean state.
    """
    from pydantic_ai.mcp import MCPToolset

    class SessionSafeMCPToolset(MCPToolset):
        async def __aenter__(self) -> Any:
            async with self._enter_lock:
                if not self._running_count:
                    for name in _SESSION_STATE:
                        setattr(self, name, None)
            return await super().__aenter__()

        async def __aexit__(self, *args: Any) -> bool | None:
            if not self._running_count:
                return await super().__aexit__(*args)  # unbalanced: let it raise
            try:
                return await super().__aexit__(*args)
            except Exception as exc:
                logger.warning(
                    "MCP session teardown failed",
                    server=self.id,
                    error=describe_exception(exc),
                )
                return None

    return SessionSafeMCPToolset


def _toolset(transport: Any, options: dict[str, Any]) -> Any:
    options = {_RENAMED.get(key, key): value for key, value in options.items()}
    tool_prefix = options.pop("tool_prefix", None)
    options.pop("http_client", None)
    # 1.x gave every server's tools one retry of their own; MCPToolset's None
    # inherits the agent's tool budget, which is 0 for some agents.
    options.setdefault("max_retries", 1)
    toolset = toolset_class()(transport, **options)
    # FastMCP 4's default probes ``server/discover`` before the initialize
    # handshake; servers on MCP SDK 1.x answer with a validation-error dump on
    # stderr. Connect with the handshake. (A public attribute of fastmcp's
    # Client, read when it connects; harmless on FastMCP 3.)
    toolset.client.mode = "legacy"
    return toolset.prefixed(tool_prefix) if tool_prefix else toolset


def unwrap(server: Any) -> Any:
    """The ``MCPToolset`` under any ``.prefixed()`` wrapper."""
    while hasattr(server, "wrapped") and not hasattr(server, "client"):
        server = server.wrapped
    return server


async def call_tool_result(
    server: Any,
    name: str,
    arguments: dict[str, Any],
    *,
    meta: dict[str, Any] | None = None,
) -> Any:
    """Call a tool on a connected server and return the raw MCP
    ``CallToolResult``, untouched by pydantic-ai's result mapping, with
    ``meta`` as the request ``_meta``. For hosts that hand MCP results on
    as-is (an MCP-App iframe expects exactly that shape)."""
    return await unwrap(server).client.call_tool_mcp(name, arguments, meta=meta)
