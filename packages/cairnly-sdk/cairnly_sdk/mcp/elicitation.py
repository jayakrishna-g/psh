"""MCP elicitation handler for outer agents.

Bridges the MCP elicitation protocol (server requests user input) to the
WebSocket-based client communication layer. When an MCP server calls
``ctx.elicit()``, PydanticAI's ``MCPServer`` invokes our callback, which:

1. Converts the MCP SDK params to our ``ElicitationRequest`` model
2. Stores a pending ``asyncio.Future``
3. The WebSocket handler sends the request to the client and later resolves
   the future when the client responds

This handler uses a **blocking** pattern (``await Future``) which is safe
because:
- Each outer agent session has its own event loop / coroutine
- The WebSocket handler receives and routes responses concurrently
- The consolidated worker is NOT affected (it doesn't use elicitation)
"""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import uuid
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

import structlog

from cairnly_sdk.elicitation import ElicitationRequest, ElicitationResponse

if TYPE_CHECKING:
    from mcp import types as mcp_types

logger = structlog.get_logger(__name__)


# Per-request emitter used to surface a new elicitation request to the
# client. Set by the agent-run caller (e.g. the local runtime's prompt
# service) before invoking the agent; the MCP callback reads it via
# ``get_current_elicitation_emitter()``. ``None`` — the default — means
# "no emitter configured"; the callback still blocks on the future but
# the client will never see the request, so the call will eventually
# time out. Using a ContextVar keeps each prompt task independent even
# when multiple chats in the same workspace run concurrently.
_current_elicitation_emitter: contextvars.ContextVar[
    Callable[[ElicitationRequest], Awaitable[None]] | None
] = contextvars.ContextVar("_current_elicitation_emitter", default=None)

# A restart loses the Future that was waiting inside the MCP client. The local
# Runtime can replay the durable user turn and bind the user's already-received
# response here. When the same MCP request is reached again, it is consumed
# immediately instead of publishing a second form and blocking again.
_preapproved_elicitations: contextvars.ContextVar[dict[str, ElicitationResponse] | None] = (
    contextvars.ContextVar("_preapproved_elicitations", default=None)
)


def set_current_elicitation_emitter(
    emitter: Callable[[ElicitationRequest], Awaitable[None]] | None,
) -> contextvars.Token[Callable[[ElicitationRequest], Awaitable[None]] | None]:
    """Install a per-request emitter. Returns a token for ``reset``."""
    return _current_elicitation_emitter.set(emitter)


def reset_current_elicitation_emitter(
    token: contextvars.Token[Callable[[ElicitationRequest], Awaitable[None]] | None],
) -> None:
    """Restore the previous emitter bound to ``token``."""
    # Bound inside ``run_prompt``'s async generator and reset in a ``finally``
    # that straddles the ``yield``. When the generator is GC-finalized in a
    # different context than the one that called ``set()`` (abandoned mid-turn),
    # ``reset`` raises ``ValueError: Token was created in a different Context``.
    # The originating context is already gone, so swallow it.
    try:
        _current_elicitation_emitter.reset(token)
    except ValueError:
        pass


def make_elicitation_key(
    server_alias: str,
    message: str,
    requested_schema: dict[str, Any] | None,
) -> str:
    """Return the stable identity used to match a replayed elicitation."""
    schema_str = json.dumps(requested_schema, sort_keys=True) if requested_schema else ""
    raw = f"{server_alias}:{message}:{schema_str}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def set_preapproved_elicitation(
    request: ElicitationRequest,
    response: ElicitationResponse,
) -> contextvars.Token[dict[str, ElicitationResponse] | None]:
    """Bind one restart-resume response to the current agent-run context."""
    key = make_elicitation_key(
        request.server_alias,
        request.message,
        request.requested_schema,
    )
    return _preapproved_elicitations.set({key: response})


def reset_preapproved_elicitation(
    token: contextvars.Token[dict[str, ElicitationResponse] | None],
) -> None:
    try:
        _preapproved_elicitations.reset(token)
    except ValueError:
        pass


def take_preapproved_elicitation(
    server_alias: str,
    message: str,
    requested_schema: dict[str, Any] | None,
) -> ElicitationResponse | None:
    """Consume a matching restart-resume response, if one is bound."""
    responses = _preapproved_elicitations.get()
    if not responses:
        return None
    return responses.pop(
        make_elicitation_key(server_alias, message, requested_schema),
        None,
    )


def _make_elicitation_key(server_alias: str, params: mcp_types.ElicitRequestParams) -> str:
    """Create a stable key for matching pre-approved responses to elicitation requests.

    Uses server alias + message + schema hash so that when the agent re-runs
    a tool after approval, the same elicitation request finds the stored response.
    """
    return make_elicitation_key(
        server_alias,
        params.message,
        getattr(params, "requestedSchema", None),
    )


# ---------------------------------------------------------------------------
# Global elicitation_id → handler registry
# ---------------------------------------------------------------------------
#
# Elicitation IDs are globally unique UUIDs. Backends that previously had to
# walk every active session to find which handler owns a given pending
# elicitation can now do an O(1) dict lookup via ``find_handler(elicit_id)``.
#
# Maintained automatically by ``ElicitationHandler.callback`` — when it inserts
# into ``self._pending``, it also inserts ``elicit_id -> self`` here. The
# ``finally`` block in the callback removes the entry on resolve / cancel /
# timeout, so the registry never leaks.
#
# Module-level rather than class-level so it survives subclassing and stays
# trivially testable without import gymnastics.

_GLOBAL_HANDLERS: dict[str, ElicitationHandler] = {}


def find_handler(elicitation_id: str) -> ElicitationHandler | None:
    """O(1) lookup of the handler that owns a pending elicitation, if any.

    Returns ``None`` if no handler is currently waiting on this elicitation
    (already resolved, never registered, or registered then cleaned up).
    """
    return _GLOBAL_HANDLERS.get(elicitation_id)


class ElicitationHandler:
    """Handles MCP elicitation requests for a single outer agent session.

    Two modes of operation:

    **Blocking (WebSocket)**: The callback blocks on an ``asyncio.Future``.
    The WebSocket message loop concurrently receives the client's response
    and calls :meth:`resolve` to unblock the callback.

    **Pre-approved (stream-and-resume)**: Before re-running an agent turn,
    call :meth:`pre_approve` with the client's response. The callback finds
    the stored response and returns immediately without blocking.
    """

    def __init__(self, timeout: float = 120.0) -> None:
        self._pending: dict[str, asyncio.Future[ElicitationResponse]] = {}
        self._pre_approved: dict[str, ElicitationResponse] = {}
        self._last_request: ElicitationRequest | None = None
        self._timeout = timeout

    @property
    def last_request(self) -> ElicitationRequest | None:
        """The most recent unresolved elicitation request, if any."""
        return self._last_request

    def pre_approve(self, key: str, response: ElicitationResponse) -> None:
        """Store a response to be returned immediately on the next matching elicitation."""
        self._pre_approved[key] = response

    def pre_approve_for_request(
        self,
        request: ElicitationRequest,
        response: ElicitationResponse,
    ) -> None:
        """Store a pre-approved response keyed by the original request's attributes."""
        raw = f"{request.server_alias}:{request.message}:{json.dumps(request.requested_schema, sort_keys=True) if request.requested_schema else ''}"
        key = hashlib.sha256(raw.encode()).hexdigest()[:16]
        self._pre_approved[key] = response

    def clear(self) -> None:
        """Clear all pending futures and pre-approved responses."""
        for elicit_id, future in self._pending.items():
            if not future.done():
                future.cancel()
            # Drop our entries from the global registry too.
            _GLOBAL_HANDLERS.pop(elicit_id, None)
        self._pending.clear()
        self._pre_approved.clear()
        self._last_request = None

    async def callback(
        self,
        context: Any,
        params: Any,
        *,
        server_alias: str = "unknown",
    ) -> Any:
        """PydanticAI-compatible ``elicitation_callback``.

        Annotated with ``Any`` so ``typing.get_type_hints`` resolves on both MCP
        SDK majors without importing it here: ``context`` is
        ``RequestContext[ClientSession, Any]`` on mcp 1 and
        ``ClientRequestContext`` on mcp 2, ``params`` is ``ElicitRequestParams``,
        and the result an ``ElicitResult`` or ``ErrorData``.

        Args:
            context: MCP client session request context.
            params: The elicitation parameters from the MCP server.
            server_alias: Alias of the MCP server (injected via ``functools.partial``).

        Returns:
            An ``ElicitResult`` (accept/decline/cancel) or ``ErrorData`` on failure.
        """
        # Imported on use: runtimes load this module for their own approvals,
        # and the MCP SDK should not load with them.
        from mcp import types as mcp_types

        key = _make_elicitation_key(server_alias, params)

        replay_response = take_preapproved_elicitation(
            server_alias,
            params.message,
            getattr(params, "requestedSchema", None),
        )
        if replay_response is not None:
            logger.info(
                "Elicitation resumed from durable response",
                server_alias=server_alias,
                key=key,
            )
            return mcp_types.ElicitResult(
                action=replay_response.action,
                content=replay_response.content,
            )

        # Check for pre-approved response (stream-and-resume pattern)
        if key in self._pre_approved:
            response = self._pre_approved.pop(key)
            logger.debug("Elicitation pre-approved", server_alias=server_alias, key=key)
            return mcp_types.ElicitResult(action=response.action, content=response.content)

        # Build our request model
        elicit_id = uuid.uuid4().hex
        request = ElicitationRequest(
            elicitation_id=elicit_id,
            server_alias=server_alias,
            mode=getattr(params, "mode", "form"),
            message=params.message,
            requested_schema=(
                getattr(params, "requestedSchema", None)
                if hasattr(params, "requestedSchema")
                else None
            ),
            url=getattr(params, "url", None),
        )
        self._last_request = request

        # Create future and wait for resolution (WebSocket handler will call resolve())
        loop = asyncio.get_running_loop()
        future: asyncio.Future[ElicitationResponse] = loop.create_future()
        self._pending[elicit_id] = future
        # Register globally so the SocketIO server can do O(1) lookup
        # without walking active sessions.
        _GLOBAL_HANDLERS[elicit_id] = self

        logger.info(
            "Elicitation requested, waiting for client response",
            server_alias=server_alias,
            elicitation_id=elicit_id,
            mode=request.mode,
        )

        # Publish the request to the client so the user can actually respond.
        # Without this, the future below would just time out after self._timeout.
        emitter = _current_elicitation_emitter.get()
        if emitter is not None:
            try:
                await emitter(request)
            except Exception:  # pragma: no cover — emit failure shouldn't kill the tool
                logger.warning(
                    "Elicitation emitter raised; continuing to wait for client",
                    server_alias=server_alias,
                    elicitation_id=elicit_id,
                    exc_info=True,
                )
        else:
            logger.warning(
                "No elicitation emitter bound to this context — client will never see the request",
                server_alias=server_alias,
                elicitation_id=elicit_id,
            )

        try:
            response = await asyncio.wait_for(future, timeout=self._timeout)
            return mcp_types.ElicitResult(action=response.action, content=response.content)
        except TimeoutError:
            logger.warning(
                "Elicitation timed out, auto-declining",
                server_alias=server_alias,
                elicitation_id=elicit_id,
            )
            return mcp_types.ElicitResult(action="decline")
        except asyncio.CancelledError:
            # Task cancellation means the owning turn/runtime is stopping. Let
            # it unwind instead of converting shutdown into an ordinary tool
            # result that could continue and overwrite a durable checkpoint.
            raise
        finally:
            self._pending.pop(elicit_id, None)
            _GLOBAL_HANDLERS.pop(elicit_id, None)
            self._last_request = None

    def resolve(self, elicitation_id: str, response: ElicitationResponse) -> bool:
        """Resolve a pending elicitation future with the client's response.

        Called by the WebSocket message handler when a ``ClientMessage``
        of type ``elicitation_response`` arrives.

        Returns:
            True if the future was resolved, False if not found or already done.
        """
        future = self._pending.get(elicitation_id)
        if future is None or future.done():
            logger.warning("Elicitation resolve failed: not found or already done", elicitation_id=elicitation_id)
            return False
        future.set_result(response)
        return True
