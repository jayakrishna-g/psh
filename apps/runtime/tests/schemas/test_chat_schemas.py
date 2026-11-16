from __future__ import annotations

from local_runtime.schemas.chat import CreateChatMessageRequest


def test_create_chat_message_has_no_legacy_image_field() -> None:
    assert "images" not in CreateChatMessageRequest.model_fields
