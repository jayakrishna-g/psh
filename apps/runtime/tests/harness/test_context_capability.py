"""The context capabilities measure what a request really carries.

Driven through a real pydantic-ai Agent: its instructions and tool definitions
reach the capability the way they do in a chat, and its responses carry the
provider's input token count.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.capabilities.subagent.context import SubAgentContextManagerCapability
from local_runtime.harness.context_manager import DurableContextManagerCapability
from local_runtime.harness.context_tokens import count_runtime_context_tokens, estimate_text_tokens
from local_runtime.harness.summarizer import RuntimeSummarizationProcessor
from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.usage import RequestUsage

INSTRUCTIONS = "Work carefully and explain each change you make to the project. " * 250
PROMPT = "please review the following notes and keep them in mind " * 360


def _capability(window: int, **kwargs) -> DurableContextManagerCapability:
    return DurableContextManagerCapability(
        summarization_model=TestModel(),
        max_tokens=window,
        compress_threshold=0.85,
        token_counter=count_runtime_context_tokens,
        **kwargs,
    )


def _agent(capability, responses: list[ModelResponse] | None = None, *, agreeing=False) -> Agent:
    """An agent whose model plays ``responses`` in order, or, ``agreeing``, a
    tool call then an answer, each reporting exactly our estimate as its count."""
    calls = 0

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        nonlocal calls
        calls += 1
        if responses is not None:
            return responses.pop(0)
        usage = RequestUsage(input_tokens=capability._last_request_estimate)
        if calls == 1:
            return ModelResponse(parts=[ToolCallPart("lookup", {"query": "notes"})], usage=usage)
        return ModelResponse(parts=[TextPart("done")], usage=usage)

    agent = Agent(FunctionModel(model), instructions=INSTRUCTIONS, capabilities=[capability])

    @agent.tool_plain
    def lookup(query: str) -> str:
        """Look something up in the project notes."""
        return "nothing found"

    return agent


def _recording_handler(calls: list[int]):
    async def handler(_cap, messages, tokens_before, _reason):
        calls.append(tokens_before)
        return messages  # a skipped compaction: the request goes on unchanged

    return handler


@pytest.mark.asyncio
async def test_instructions_and_tools_count_toward_the_trigger() -> None:
    # The prompt alone (~5K tokens) is under 85% of a 10K window; with the
    # instructions (~4K) the request is over it.
    assert estimate_text_tokens(PROMPT) < 8_500
    calls: list[int] = []
    capability = _capability(10_000)
    capability.compaction_handler = _recording_handler(calls)

    await _agent(capability, [ModelResponse(parts=[TextPart("ok")])]).run(PROMPT)

    assert len(calls) == 1
    assert calls[0] >= estimate_text_tokens(PROMPT) + estimate_text_tokens(INSTRUCTIONS)
    assert capability.ledger.overhead_tokens > estimate_text_tokens(INSTRUCTIONS)


@pytest.mark.asyncio
async def test_the_providers_count_for_one_request_corrects_the_next() -> None:
    reported: list[tuple[int, int | None, float, float]] = []
    capability = _capability(1_000_000)
    capability.on_usage_update = lambda pct, total, window, threshold: reported.append(
        (total, capability._last_request_estimate, capability.ledger.calibration, threshold)
    )
    responses = [
        ModelResponse(
            parts=[ToolCallPart("lookup", {"query": "notes"})],
            usage=RequestUsage(input_tokens=15_000, cache_read_tokens=12_000),
        ),
        ModelResponse(
            parts=[TextPart("done")],
            usage=RequestUsage(input_tokens=15_200, cache_read_tokens=14_900),
        ),
    ]

    await _agent(capability, responses).run("look it up")

    (first, first_estimate, first_calibration, threshold), (second, second_estimate, calibration, _) = reported
    # The first request is measured as estimated; its provider count of
    # 15,000 then corrects the measure of the second.
    assert first_calibration == 1.0
    assert first == first_estimate
    assert calibration == pytest.approx(15_000 / first_estimate)
    assert second == round(second_estimate * 15_000 / first_estimate)
    assert threshold == 0.85
    # What the provider said about the last request, cache included.
    assert (capability.ledger.request_tokens, capability.ledger.cached_tokens) == (15_200, 14_900)


@pytest.mark.asyncio
async def test_a_request_large_only_by_its_tools_does_not_compact() -> None:
    # The instructions alone (~4K tokens) exceed 85% of a 4K window; a short
    # conversation has nothing a summary could shrink.
    calls: list[int] = []
    capability = _capability(4_000)
    capability.compaction_handler = _recording_handler(calls)

    await _agent(capability, agreeing=True).run("look it up")

    # Every request was over the trigger, and none compacted.
    assert capability.ledger.calibration == 1.0
    assert capability.ledger.total(0) >= capability.trigger_tokens()
    assert calls == []


@pytest.mark.asyncio
async def test_a_subagent_compacts_on_the_measured_request() -> None:
    summaries: list[str] = []

    def summarizer(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        summaries.append(messages[-1].parts[-1].content)
        return ModelResponse(parts=[TextPart("summary of the notes")])

    capability = SubAgentContextManagerCapability(
        summarization_model=FunctionModel(summarizer),
        max_tokens=10_000,
        compress_threshold=0.85,
        token_counter=count_runtime_context_tokens,
    )
    responses = [
        ModelResponse(parts=[ToolCallPart("lookup", {"query": "notes"})]),
        ModelResponse(parts=[TextPart("done")]),
    ]

    await _agent(capability, responses).run(PROMPT)

    # Messages alone stay under the trigger; with the instructions they reach it.
    assert capability.compression_count >= 1
    assert summaries and "keep them in mind" in summaries[0]


def test_both_capabilities_summarize_the_whole_history() -> None:
    durable = _capability(100_000)
    subagent = SubAgentContextManagerCapability(summarization_model=TestModel(), max_tokens=100_000)
    for capability in (durable, subagent):
        processor = capability._summarization_processor
        assert isinstance(processor, RuntimeSummarizationProcessor)
        assert processor.trim_tokens_to_summarize is None
        assert processor.max_input_tokens == 100_000
