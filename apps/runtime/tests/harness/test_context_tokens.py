from __future__ import annotations

import json
import math

import pytest
from local_runtime.harness.context_tokens import (
    MIN_CONVERSATION_TOKENS,
    ContextTokenLedger,
    count_runtime_context_tokens,
    estimate_text_tokens,
    measure_request_overhead,
)
from pydantic_ai.messages import (
    BinaryContent,
    ImageUrl,
    InstructionPart,
    ModelRequest,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.tools import ToolDefinition
from pydantic_ai_summarization import count_tokens_approximately


def test_binary_image_tool_return_is_counted_as_bounded_multimodal_context() -> None:
    screenshot = BinaryContent(data=b"x" * 1_000_000, media_type="image/png")
    messages = [
        ModelRequest(
            parts=[
                ToolReturnPart(
                    tool_name="browser_screenshot",
                    tool_call_id="call-browser-screenshot",
                    content=["Captured screenshot.", screenshot],
                )
            ]
        )
    ]

    upstream_estimate = count_tokens_approximately(messages)
    runtime_estimate = count_runtime_context_tokens(messages)

    assert upstream_estimate > 200_000
    assert 2_000 <= runtime_estimate < 3_000


def test_user_image_urls_are_counted_without_fetching_or_stringifying_images() -> None:
    messages = [
        ModelRequest(
            parts=[
                UserPromptPart(
                    content=[
                        "What is visible here?",
                        ImageUrl(
                            url="https://example.test/screenshot.png",
                            media_type="image/png",
                        ),
                    ]
                )
            ]
        )
    ]

    # 2,000 for the image; the words at four characters a token, the "?" as a symbol.
    assert count_runtime_context_tokens(messages) == 2_006


# Provider counts these were fitted to (deepseek-v4.1-flash,
# 2026-10-25): 3,000 Chinese characters made 2,858 tokens, 8,000 characters
# of JSON 3,102. chars/4 had said 750 and 2,000.


def test_chinese_counts_about_a_token_a_character() -> None:
    text = "运行时会把每个聊天保存为多个分段，" * 100
    assert len(text) == 1_700
    assert 1_600 <= estimate_text_tokens(text) <= 1_800
    request = ModelRequest(parts=[UserPromptPart(content=text)])
    assert count_runtime_context_tokens([request]) == estimate_text_tokens(text)


def test_json_and_code_count_denser_than_prose() -> None:
    prose = "the runtime keeps each chat in segments and compacts history " * 40
    rows = [{"id": f"evt_{n:05d}", "tokens": n * 37 % 9973, "path": f"/src/m{n % 17}.py"} for n in range(80)]
    data = json.dumps(rows)
    # Prose stays at four characters a token.
    assert estimate_text_tokens(prose) == math.ceil(len(prose) / 4)
    # JSON measured 2.6 characters a token; four would undercount it by half.
    assert len(data) / estimate_text_tokens(data) == pytest.approx(2.6, abs=0.4)


def test_request_overhead_counts_instructions_and_tool_definitions() -> None:
    instructions = "You are a coding agent. Read before you edit. " * 40
    tool = ToolDefinition(
        name="read_file",
        description="Read a file from the workspace.",
        parameters_json_schema={
            "type": "object",
            "properties": {"path": {"type": "string"}, "limit": {"type": "integer"}},
            "required": ["path"],
        },
    )
    params = ModelRequestParameters(
        function_tools=[tool], instruction_parts=[InstructionPart(content=instructions)]
    )
    tools_only = ModelRequestParameters(function_tools=[tool])

    overhead = measure_request_overhead(params)
    tools_overhead = measure_request_overhead(tools_only)
    assert overhead.total == pytest.approx(estimate_text_tokens(instructions) + tools_overhead.total, abs=1)
    # Instructions without a source id are the system prompt; tools without an
    # MCP source are the runtime's own.
    assert overhead.system_prompt == pytest.approx(estimate_text_tokens(instructions), abs=1)
    assert (tools_overhead.system_tool_count, tools_overhead.mcp_servers) == (1, ())
    assert tools_overhead.total > 20
    assert measure_request_overhead(ModelRequestParameters()).total == 0
    assert measure_request_overhead(None).total == 0


def test_the_providers_count_corrects_later_estimates() -> None:
    ledger = ContextTokenLedger(overhead_tokens=1_000)
    assert ledger.total(9_000) == 10_000

    ledger.calibrate(10_000, 25_000)
    assert ledger.total(9_000) == 25_000
    assert ledger.scale(4_000) == 10_000

    # One implausible count moves the estimate by 4x at most.
    ledger.calibrate(10_000, 1_000_000)
    assert ledger.calibration == 4.0
    ledger.calibrate(10_000, 1_000)
    assert ledger.calibration == 0.5
    # A response without a count, or a request we never measured, changes nothing.
    ledger.calibrate(10_000, None)
    ledger.calibrate(None, 5_000)
    assert ledger.calibration == 0.5
    # The provider's counts are kept, the cache never more than the request.
    ledger.record_usage(None, 5_000, 9_000)
    assert (ledger.request_tokens, ledger.cached_tokens, ledger.calibration) == (5_000, 5_000, 0.5)
    ledger.record_usage(10_000, None, 3_000)
    assert ledger.request_tokens == 5_000


def test_the_trigger_stays_above_what_every_request_carries() -> None:
    ledger = ContextTokenLedger(overhead_tokens=35_600)
    # A 32K setting on a 1M window sits below the instructions and tools alone.
    assert ledger.trigger_tokens(1_000_000, 0.032) == 35_600 + MIN_CONVERSATION_TOKENS
    assert ledger.trigger_tokens(1_000_000, 0.85) == 850_000
    # On a small window the room is a quarter of it, and the window caps it all.
    assert ContextTokenLedger().trigger_tokens(1_000, 0.85) == 850
    assert ledger.trigger_tokens(40_000, 0.85) == 40_000
    assert ledger.trigger_tokens(None, 0.85) is None


def test_a_conversation_too_small_to_shrink_is_not_compacted() -> None:
    ledger = ContextTokenLedger(overhead_tokens=35_600)
    # Over the floor, and the conversation is worth summarizing.
    assert ledger.compaction_due(20_000, 1_000_000, 0.032)
    assert not ledger.compaction_due(10_000, 1_000_000, 0.032)
    # The instructions and tools alone nearly fill a 40K window: compacting a
    # 2K conversation could not bring a request under it, every request would.
    assert not ledger.compaction_due(2_000, 40_000, 0.85)
    assert ledger.compaction_due(12_000, 40_000, 0.85)
