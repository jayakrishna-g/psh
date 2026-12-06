"""Check a chat's harness can take a prompt before Socket.IO starts or queues it."""

from __future__ import annotations

from typing import TYPE_CHECKING

from cairnly_sdk.chat.service import ChatDomainError
from cairnly_sdk.client.ws_protocol import PromptAck, PromptMessage

from local_runtime.composer import normalize_composer_preferences

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager


async def check_harness_prompt(manager: SessionManager, message: PromptMessage) -> PromptAck | None:
    """A refusal when the chat's harness cannot take ``message``, otherwise ``None``.

    The read is serialized with composer saves, but the lock is not held while
    the prompt is admitted: a turn takes it to end, so a slow admission (such as
    a workspace being archived) would otherwise keep Stop from ending that turn.
    """

    async def admit() -> None:
        try:
            chat = await manager.chat_repository.get_chat(message.chat_id)
        except (KeyError, ChatDomainError):
            # Not created yet (an integration's first message): the submit path
            # handles it, and a chat that does not exist runs no external agent.
            return
        preferences = normalize_composer_preferences(chat.metadata.get("composer_preferences"))
        if preferences.harness_id != "cairnly":
            choice = next(
                (item for item in manager.harnesses.list() if item.id == preferences.harness_id),
                None,
            )
            if choice is None:
                raise ValueError("Unknown execution harness; choose a configured harness")
            if not choice.available:
                raise ValueError(choice.reason or "Harness is not installed on this Space")
            # Any agent resumes a stopped turn: its session kept the work.
            if message.mode not in {"append", "continue", *choice.history_modes}:
                raise ValueError("This operation is not supported by this agent; start a new chat")
            if message.image_urls:
                raise ValueError("Attach images through Scratchpad")

    try:
        await manager.run_chat_metadata_operation(message.chat_id, admit)
    except (KeyError, ValueError) as error:
        return PromptAck(
            accepted=False,
            submission_id=message.submission_id,
            error=str(error),
            error_code="invalid_execution_request",
        )
    return None
