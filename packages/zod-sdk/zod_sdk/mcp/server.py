"""Generic MCP server with built-in context-policy controls.

``MCPServer`` replaces ``ContextPolicyMCPProxy`` as the primary way
to author MCP tool servers.  It wraps ``FastMCP`` and extends
``tool()`` with ``include_in_context`` / ``context_summary`` parameters
so that tool authors can declaratively control what stays in the LLM's
conversation window.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable
from functools import wraps
from typing import Any

from fastmcp import FastMCP

from .tool_context import (
    CONTEXT_POLICY_EXCLUDE,
    attach_context_markers,
    render_context_summary,
    resolve_context_policy,
)


class MCPServer:
    """MCP tool server with declarative context-policy controls.

    Wraps a ``FastMCP`` instance and extends its ``tool()`` decorator to
    support ``include_in_context`` and ``context_summary`` parameters.  All
    other ``FastMCP`` attributes are forwarded transparently.

    Usage::

        server = MCPServer("my-service")

        @server.tool()
        async def list_items(...):
            ...

        @server.tool(include_in_context=False)
        async def read_large_payload(...):
            ...

        @server.tool(
            include_in_context=False,
            context_summary="Edited {title} (id={artifact_id})",
        )
        async def update_item(...):
            ...
    """

    def __init__(self, name: str, **fastmcp_kwargs: Any) -> None:
        self._mcp = FastMCP(name, **fastmcp_kwargs)

    # -- transparent forwarding -------------------------------------------------

    def __getattr__(self, name: str) -> Any:
        return getattr(self._mcp, name)

    @property
    def raw_mcp(self) -> FastMCP:
        """Underlying ``FastMCP`` instance."""
        return self._mcp

    # -- tool decorator ---------------------------------------------------------

    def tool(
        self,
        *decorator_args: Any,
        include_in_context: bool | None = None,
        context_summary: str | None = None,
        **decorator_kwargs: Any,
    ) -> Any:
        """Register an MCP tool with optional context-policy metadata.

        Parameters
        ----------
        include_in_context:
            ``True``  – tool args+result stay in the LLM context window.
            ``False`` – tool result is replaced with a summary.
            ``None``  – use the framework default (currently *include*).
        context_summary:
            Python format-string that produces the summary text when the
            tool result is excluded.  Placeholders are filled from the
            result dict (e.g. ``"{title}"``).
        """
        # Support bare ``@server.tool`` (no parens)
        if (
            decorator_args
            and len(decorator_args) == 1
            and callable(decorator_args[0])
            and not decorator_kwargs
        ):
            func = decorator_args[0]
            return self._decorate(
                func,
                include_in_context=include_in_context,
                context_summary=context_summary,
                base_decorator=self._mcp.tool(),
                explicit_name=None,
            )

        base_decorator = self._mcp.tool(*decorator_args, **decorator_kwargs)
        explicit_name = decorator_kwargs.get("name")

        def _wrapper(func: Callable[..., Any]) -> Any:
            return self._decorate(
                func,
                include_in_context=include_in_context,
                context_summary=context_summary,
                base_decorator=base_decorator,
                explicit_name=explicit_name if isinstance(explicit_name, str) else None,
            )

        return _wrapper

    # -- internal ---------------------------------------------------------------

    def _decorate(
        self,
        func: Callable[..., Any],
        *,
        include_in_context: bool | None,
        context_summary: str | None,
        base_decorator: Callable[[Callable[..., Any]], Any],
        explicit_name: str | None,
    ) -> Any:
        tool_name = explicit_name or func.__name__
        policy = resolve_context_policy(
            tool_name=tool_name,
            include_in_context=include_in_context,
        )

        if inspect.iscoroutinefunction(func):

            @wraps(func)
            async def _async_wrapped(*args: Any, **kwargs: Any) -> Any:
                result = await func(*args, **kwargs)
                summary = None
                if policy == CONTEXT_POLICY_EXCLUDE:
                    summary = render_context_summary(
                        tool_name=tool_name,
                        result=result,
                        template=context_summary,
                    )
                return attach_context_markers(
                    result,
                    context_policy=policy,
                    context_summary=summary,
                )

            return base_decorator(_async_wrapped)

        @wraps(func)
        def _sync_wrapped(*args: Any, **kwargs: Any) -> Any:
            result = func(*args, **kwargs)
            summary = None
            if policy == CONTEXT_POLICY_EXCLUDE:
                summary = render_context_summary(
                    tool_name=tool_name,
                    result=result,
                    template=context_summary,
                )
            return attach_context_markers(
                result,
                context_policy=policy,
                context_summary=summary,
            )

        return base_decorator(_sync_wrapped)


def request_meta(ctx: Any = None) -> dict[str, Any]:
    """The current MCP request's ``_meta`` as a dict; ``{}`` outside a request.

    Callers forward identity there (``chat_id``, ``user_id``). FastMCP 3 (MCP
    SDK 1) exposes it as a pydantic ``Meta`` model carrying the extra keys as
    attributes, FastMCP 4 (MCP SDK 2) as a plain dict, so ``getattr`` reads
    find nothing on 4.
    """
    try:
        if ctx is None:
            from fastmcp.server.dependencies import get_context

            ctx = get_context()
        meta = ctx.request_context.meta
    except Exception:  # no active MCP request
        return {}
    if isinstance(meta, dict):
        return meta
    model_dump = getattr(meta, "model_dump", None)
    return model_dump() if callable(model_dump) else {}


__all__ = ["MCPServer", "request_meta"]
