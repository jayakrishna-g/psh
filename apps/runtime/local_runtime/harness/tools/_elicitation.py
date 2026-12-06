"""Shared elicitation helper for in-process tools.

Tools that need to pause and ask the user something (safecmd command approval,
ask_user_question) use this module instead of the MCP elicitation protocol.

The mechanism mirrors ElicitationHandler.callback but without the MCP layer:
1. Build an ElicitationRequest with a unique id
2. Register a _FutureProxy in _GLOBAL_HANDLERS so the SocketIO server can
   resolve it when the client responds (same O(1) lookup path as before)
3. Emit the request to the client via the _current_elicitation_emitter ContextVar
   (set by SessionManager.run_prompt before the agent runs)
4. Await the future; clean up the registry in finally
"""

from __future__ import annotations

import asyncio
import uuid
from typing import TYPE_CHECKING, Any, cast

from local_runtime.schemas.elicitation import (
    ElicitationRequest,
    ElicitationResponse,
)
from cairnly_sdk.mcp.elicitation import (
    _GLOBAL_HANDLERS,
    _current_elicitation_emitter,
    take_preapproved_elicitation,
)

if TYPE_CHECKING:
    from cairnly_sdk.elicitation import ElicitationRequest as SdkElicitationRequest
    from cairnly_sdk.mcp.elicitation import ElicitationHandler


class _FutureProxy:
    """Minimal proxy that satisfies the _GLOBAL_HANDLERS resolve() interface."""

    def __init__(self, future: asyncio.Future[ElicitationResponse]) -> None:
        self._future = future

    def resolve(self, elicitation_id: str, response: ElicitationResponse) -> bool:
        if not self._future.done():
            self._future.set_result(response)
            return True
        return False


async def elicit(
    *,
    server_alias: str,
    message: str,
    requested_schema: dict[str, Any],
    timeout: float | None = None,
) -> ElicitationResponse | None:
    """Emit an elicitation request and wait for the user's response.

    Returns the ElicitationResponse on success, None on explicit timeout or if
    no emitter is configured (e.g. headless/test context). By default, waits
    until the user responds.
    """
    replay_response = take_preapproved_elicitation(
        server_alias,
        message,
        requested_schema,
    )
    if replay_response is not None:
        return ElicitationResponse.model_validate(replay_response.model_dump())

    elicit_id = uuid.uuid4().hex
    request = ElicitationRequest(
        elicitation_id=elicit_id,
        server_alias=server_alias,
        mode="form",
        message=message,
        requested_schema=requested_schema,
    )

    loop = asyncio.get_running_loop()
    future: asyncio.Future[ElicitationResponse] = loop.create_future()
    # The SDK's registry only ever calls resolve(), which the proxy provides.
    _GLOBAL_HANDLERS[elicit_id] = cast("ElicitationHandler", _FutureProxy(future))

    try:
        emitter = _current_elicitation_emitter.get()
        if emitter is None:
            return None  # headless / no client connected
        # The runtime's request model mirrors the SDK's field for field.
        await emitter(cast("SdkElicitationRequest", request))
        if timeout is None:
            return await future
        return await asyncio.wait_for(future, timeout=timeout)
    except TimeoutError:
        return None
    finally:
        _GLOBAL_HANDLERS.pop(elicit_id, None)
