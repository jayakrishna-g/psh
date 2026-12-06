from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any, cast
from unittest.mock import AsyncMock

import pytest
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.scratchpad.contracts import ScratchpadError
from cairnly_sdk.client.ws_protocol import PromptMessage


def test_prompt_contract_accepts_folder_scratchpad_reference() -> None:
    message = PromptMessage(
        chat_id="chat-1",
        prompt="Review scratch:folder:ref_folder1234",
        scratch_draft_id="draft_12345678",
        scratch_refs=[
            {
                "scratch_type": "folder",
                "ref_id": "ref_folder1234",
            }
        ],
    )

    assert message.scratch_refs[0].scratch_type == "folder"


class _RejectingManager:
    async def run_prompt(
        self,
        *_args: object,
        **_kwargs: object,
    ) -> AsyncIterator[dict[str, object]]:
        if False:
            yield {}
        raise ScratchpadError(
            "scratch_reference_mismatch",
            "Scratchpad reference type does not match the staged item",
            status_code=422,
        )


@pytest.mark.asyncio
async def test_prompt_emits_structured_scratchpad_error_code() -> None:
    server = RuntimeSocketIOServer()
    server.manager = cast(Any, _RejectingManager())
    server.emit_error = cast(Any, AsyncMock())

    await server.handle_prompt(
        "sid-1",
        PromptMessage(chat_id="chat-1", prompt="review"),
    )

    server.emit_error.assert_awaited_once_with(
        "chat-1",
        "Scratchpad reference type does not match the staged item",
        code="scratch_reference_mismatch",
    )
