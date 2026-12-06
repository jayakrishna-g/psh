from __future__ import annotations

import pytest
from pydantic import ValidationError

from cairnly_sdk.client.ws_protocol import PromptMessage


def test_prompt_message_rejects_more_than_two_images() -> None:
    with pytest.raises(ValidationError):
        PromptMessage(
            chat_id="chat-1",
            prompt="describe these",
            image_urls=[
                "https://bucket.oss.example.com/a.png",
                "https://bucket.oss.example.com/b.png",
                "https://bucket.oss.example.com/c.png",
            ],
        )
