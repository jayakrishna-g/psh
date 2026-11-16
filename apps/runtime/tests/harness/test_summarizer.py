"""Compaction summaries are written from the whole history."""

from __future__ import annotations

import pytest
from local_runtime.harness.context_tokens import count_runtime_context_tokens
from local_runtime.harness.summarizer import RuntimeSummarizationProcessor
from pydantic_ai.messages import (
    ImageUrl,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai_summarization import SummarizationProcessor

FILLER = "we looked at the build output and the tests again " * 60


def _turns(markers: list[str]) -> list[ModelMessage]:
    history: list[ModelMessage] = []
    for marker in markers:
        history.append(ModelRequest(parts=[UserPromptPart(content=f"{marker}: {FILLER}")]))
        history.append(ModelResponse(parts=[TextPart(content=f"Answered {marker}.")]))
    return history


def _processor(window: int, prompts: list[str], cls=RuntimeSummarizationProcessor):
    def summarize(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        prompt = messages[-1].parts[-1].content
        prompts.append(prompt)
        return ModelResponse(parts=[TextPart(content=f"summary {len(prompts)}")])

    return cls(
        model=FunctionModel(summarize),
        trigger=("messages", 1),
        keep=("messages", 0),
        token_counter=count_runtime_context_tokens,
        max_input_tokens=window,
    )


@pytest.mark.asyncio
async def test_the_summary_sees_the_start_of_a_long_history() -> None:
    history = _turns([f"TURN-{n:02d}" for n in range(12)])
    upstream_prompts: list[str] = []
    prompts: list[str] = []

    # Upstream keeps the last 16,000 characters of this ~36,000.
    await _processor(200_000, upstream_prompts, SummarizationProcessor).process(history, force=True)
    result = await _processor(200_000, prompts).process(history, force=True)

    assert "TURN-00" not in upstream_prompts[0]
    assert len(prompts) == 1
    assert all(f"TURN-{n:02d}" in prompts[0] for n in range(12))
    assert result.summary == "summary 1"


@pytest.mark.asyncio
async def test_a_history_larger_than_one_request_is_summarized_in_parts() -> None:
    history = _turns([f"TURN-{n:02d}" for n in range(12)])
    prompts: list[str] = []

    # A 10K window leaves 6K tokens of history a request: three parts here.
    result = await _processor(10_000, prompts).process(history, force=True)

    *parts, merge = prompts
    assert len(parts) >= 2
    for n in range(12):
        assert sum(f"TURN-{n:02d}" in part for part in parts) == 1, n
    # Oldest first, and the merge sees every part's summary, not the history.
    assert parts[0].index("TURN-00") >= 0 and "TURN-11" in parts[-1]
    assert all(f"summary {index}" in merge for index in range(1, len(parts) + 1))
    assert "TURN-00" not in merge
    assert result.summary == f"summary {len(prompts)}"


@pytest.mark.asyncio
async def test_text_sent_with_an_attachment_is_summarized() -> None:
    history: list[ModelMessage] = [
        ModelRequest(
            parts=[
                UserPromptPart(
                    content=[
                        "Please match the header to this mock-up",
                        ImageUrl(url="https://example.test/mock.png", media_type="image/png"),
                    ]
                )
            ]
        ),
        ModelResponse(parts=[TextPart(content="Matched.")]),
    ]
    prompts: list[str] = []

    await _processor(100_000, prompts).process(history, force=True)

    assert "User: Please match the header to this mock-up [image]" in prompts[0]
