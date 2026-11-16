"""HTTP MCP connections ride the runtime's egress transport, one client per session."""

from collections.abc import Callable
from typing import Any

import httpx2
from local_runtime.network.http import make_http_client


def runtime_mcp_http_client_factory(
    *, timeout: httpx2.Timeout | float
) -> Callable[..., httpx2.AsyncClient]:
    """A FastMCP ``httpx_client_factory`` on the process transport.

    FastMCP builds a client per MCP session (passing the transport's headers)
    and closes it when the session ends, so every call returns a fresh one;
    closing it leaves the shared transport — corporate trust, proxy routing, the
    pool the connectivity loop resets — untouched.

    FastMCP always passes a timeout of its own: 30 s to connect for streamable
    HTTP, 300 s for SSE. Only its read budget (how long a session's stream may
    stay quiet) is kept; ``timeout`` sets connect, write and pool, so a
    black-holed server fails in seconds rather than minutes.
    """
    budget = httpx2.Timeout(timeout)

    def factory(
        *,
        headers: dict[str, str] | None = None,
        timeout: httpx2.Timeout | None = None,
        auth: httpx2.Auth | None = None,
        follow_redirects: bool = True,
        **_: Any,
    ) -> httpx2.AsyncClient:
        session = budget if timeout is None else httpx2.Timeout(timeout)
        return make_http_client(
            timeout=httpx2.Timeout(
                connect=budget.connect, read=session.read, write=budget.write, pool=budget.pool
            ),
            headers=headers,
            auth=auth,
            follow_redirects=follow_redirects,
        )

    return factory
