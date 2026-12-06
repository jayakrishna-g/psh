from __future__ import annotations

import asyncio
from contextlib import suppress

import pytest
from local_runtime.harness.tools._elicitation import elicit
from local_runtime.schemas.elicitation import (
    ElicitationRequest,
    ElicitationResponse,
)
from cairnly_sdk.mcp import elicitation as sdk_elicitation
from cairnly_sdk.mcp.elicitation import (
    reset_current_elicitation_emitter,
    reset_preapproved_elicitation,
    set_current_elicitation_emitter,
    set_preapproved_elicitation,
)


@pytest.fixture(autouse=True)
def _clear_elicitation_handlers():
    sdk_elicitation._GLOBAL_HANDLERS.clear()
    yield
    sdk_elicitation._GLOBAL_HANDLERS.clear()


async def test_default_elicitation_waits_until_response_without_timeout() -> None:
    captured: ElicitationRequest | None = None
    emitted = asyncio.Event()
    task: asyncio.Task | None = None

    async def delayed_emitter(request: ElicitationRequest) -> None:
        nonlocal captured
        captured = request
        emitted.set()

    token = set_current_elicitation_emitter(delayed_emitter)
    try:
        task = asyncio.create_task(
            elicit(
                server_alias="ask_user_question",
                message="Pick a path",
                requested_schema={
                    "type": "object",
                    "properties": {"choice": {"type": "string"}},
                },
            )
        )
        await asyncio.wait_for(emitted.wait(), timeout=1.0)

        await asyncio.sleep(0)
        assert not task.done()
        assert captured is not None

        handler = sdk_elicitation.find_handler(captured.elicitation_id)
        assert handler is not None
        assert handler.resolve(
            captured.elicitation_id,
            ElicitationResponse(
                elicitation_id=captured.elicitation_id,
                action="accept",
                content={"choice": "left"},
            ),
        )

        response = await asyncio.wait_for(task, timeout=1.0)
    finally:
        if task is not None and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        reset_current_elicitation_emitter(token)

    assert response is not None
    assert response.action == "accept"
    assert response.content == {"choice": "left"}
    assert sdk_elicitation.find_handler(captured.elicitation_id) is None


async def test_restart_replay_consumes_preapproved_elicitation_without_emitting() -> None:
    request = ElicitationRequest(
        elicitation_id="old-process-request",
        server_alias="ask_user_question",
        message="Pick a path",
        requested_schema={
            "type": "object",
            "properties": {"choice": {"type": "string"}},
        },
    )
    expected = ElicitationResponse(
        elicitation_id=request.elicitation_id,
        action="accept",
        content={"choice": "right"},
    )
    token = set_preapproved_elicitation(request, expected)
    try:
        response = await elicit(
            server_alias=request.server_alias,
            message=request.message,
            requested_schema=request.requested_schema or {},
        )
        # A replay response is single-use; a duplicate call has no bound
        # emitter and therefore cannot silently reuse the user's answer.
        assert await elicit(
            server_alias=request.server_alias,
            message=request.message,
            requested_schema=request.requested_schema or {},
        ) is None
    finally:
        reset_preapproved_elicitation(token)

    assert response is not None
    assert response.action == "accept"
    assert response.content == {"choice": "right"}
