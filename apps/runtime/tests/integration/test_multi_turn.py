"""Integration: a second turn loads the first turn's PERSISTED conversation off
disk and sends it to the LLM — closing the persistence -> history -> LLM loop."""

from __future__ import annotations

from pathlib import Path

import pytest
from pydantic_ai.messages import ImageUrl, ModelRequest, UserPromptPart

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import (
    ScriptedLLM,
    assistant_texts,
    text_step,
    user_prompts,
)
from tests.integration.test_turn_e2e import _build_turn_agent
from tests.runtime_notes import is_time_notice

pytestmark = pytest.mark.history


def _image_urls_seen(messages) -> list[str]:
    urls: list[str] = []
    for msg in messages:
        if not isinstance(msg, ModelRequest):
            continue
        for part in msg.parts:
            if not isinstance(part, UserPromptPart) or isinstance(part.content, str):
                continue
            for item in part.content:
                if isinstance(item, ImageUrl):
                    urls.append(item.url)
    return urls


def _user_texts_seen(messages) -> list[str]:
    texts: list[str] = []
    for msg in messages:
        if not isinstance(msg, ModelRequest):
            continue
        for part in msg.parts:
            if not isinstance(part, UserPromptPart):
                continue
            # The runtime's notice of the current time is context, not what the user typed.
            if isinstance(part.content, str):
                if not is_time_notice(part.content):
                    texts.append(part.content)
            else:
                texts.extend(item for item in part.content if isinstance(item, str) and not is_time_notice(item))
    return texts


async def test_second_turn_sends_persisted_history_to_llm(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    # One scripted model serves both turns; it records messages per model step.
    llm = ScriptedLLM([text_step("answer one"), text_step("answer two")])
    agent = _build_turn_agent(seeded, ws, llm)

    async for _ in agent.run_turn(prompt="first question"):
        pass
    async for _ in agent.run_turn(prompt="second question"):
        pass

    # Turn 1 saw only its own prompt (no prior history).
    assert user_prompts(llm.received[0]) == ["first question"]
    # Turn 2 saw turn 1's persisted user + assistant turns, then the new prompt —
    # proving run_turn loaded the prior conversation from the JSONL store.
    assert user_prompts(llm.received[1]) == ["first question", "second question"]
    assert "answer one" in assistant_texts(llm.received[1])


async def test_second_turn_sends_persisted_image_history_to_llm(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    image_url = "https://bucket.oss.example.com/chat-images/pixel.png"
    llm = ScriptedLLM([text_step("image answer one"), text_step("image answer two")])
    agent = _build_turn_agent(seeded, ws, llm, supports_image_input=True)

    async for _ in agent.run_turn(
        prompt="describe first image",
        images=[
            {
                "url": image_url,
                "media_type": "image/png",
                "file_name": "pixel.png",
                "file_size": 68,
            }
        ],
    ):
        pass
    async for _ in agent.run_turn(prompt="what did I upload?"):
        pass

    assert image_url in _image_urls_seen(llm.received[0])
    assert image_url in _image_urls_seen(llm.received[1])
    assert _user_texts_seen(llm.received[1]) == ["describe first image", "what did I upload?"]
    assert "image answer one" in assistant_texts(llm.received[1])


async def test_image_only_turn_sends_image_without_empty_text_prompt(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    image_url = "https://bucket.oss.example.com/chat-images/pixel.png"
    llm = ScriptedLLM([text_step("image-only answer"), text_step("follow-up answer")])
    agent = _build_turn_agent(seeded, ws, llm, supports_image_input=True)

    async for _ in agent.run_turn(
        prompt="",
        images=[
            {
                "url": image_url,
                "media_type": "image/png",
                "file_name": "pixel.png",
                "file_size": 68,
            }
        ],
    ):
        pass
    async for _ in agent.run_turn(prompt="what was that?"):
        pass

    assert _user_texts_seen(llm.received[0]) == []
    assert image_url in _image_urls_seen(llm.received[0])
    assert image_url in _image_urls_seen(llm.received[1])
    assert _user_texts_seen(llm.received[1]) == ["what was that?"]


async def test_a_text_only_model_gets_an_omission_notice_instead_of_the_image(
    seeded: SeededStore, tmp_path: Path
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    image_url = "https://bucket.oss.example.com/chat-images/pixel.png"
    llm = ScriptedLLM([text_step("text-only answer")])
    agent = _build_turn_agent(seeded, ws, llm)

    async for _ in agent.run_turn(
        prompt="describe this",
        images=[{"url": image_url, "media_type": "image/png", "file_name": "pixel.png", "file_size": 68}],
    ):
        pass

    assert _image_urls_seen(llm.received[0]) == []
    texts = [
        part
        for message in llm.received[0]
        if isinstance(message, ModelRequest)
        for prompt in message.parts
        if isinstance(prompt, UserPromptPart) and not isinstance(prompt.content, str)
        for part in prompt.content
        if isinstance(part, str)
    ]
    assert "describe this" in texts
    assert any(text.startswith("[Image omitted: this model does not support image input") for text in texts)
