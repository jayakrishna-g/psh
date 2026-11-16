"""Integration: verify the exact array of messages reaches the LLM.

Send a prior conversation as ``message_history`` plus a new prompt, and assert
the scripted model received the same set (prior user + assistant turns, in
order, then the new user prompt). Also verifies tool results are fed back on the
following model step.
"""

from __future__ import annotations

import pytest
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)

from tests.integration.conftest import HarnessWorld
from tests.integration.llm_mock import (
    ScriptedLLM,
    assistant_texts,
    text_step,
    tool_returns,
    tool_step,
    user_prompts,
)

pytestmark = pytest.mark.persistence


async def test_message_history_round_trips_to_llm(harness_world: HarnessWorld) -> None:
    history = [
        ModelRequest(parts=[UserPromptPart(content="first question")]),
        ModelResponse(parts=[TextPart(content="first answer")]),
        ModelRequest(parts=[UserPromptPart(content="second question")]),
        ModelResponse(parts=[TextPart(content="second answer")]),
    ]
    llm = ScriptedLLM([text_step("final answer")])

    result = await harness_world.run(
        llm, "third question", message_history=history
    )

    seen = llm.received[0]
    # The exact set of user messages reached the LLM, in order.
    assert user_prompts(seen) == [
        "first question",
        "second question",
        "third question",
    ]
    # ...along with the prior assistant turns.
    assert assistant_texts(seen) == ["first answer", "second answer"]
    assert "final answer" in str(result.output)


async def test_tool_result_is_sent_back_to_llm(harness_world: HarnessWorld) -> None:
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "x.txt", "content": "xx"}),
            text_step("ok"),
        ]
    )
    await harness_world.run(llm, "write x")

    # Step 1 saw only the new user prompt; step 2 saw the tool result.
    assert user_prompts(llm.received[0]) == ["write x"]
    assert tool_returns(llm.received[0]) == []
    assert tool_returns(llm.received[1])  # tool result present on the next step


async def test_conversation_grows_monotonically_across_steps(
    harness_world: HarnessWorld,
) -> None:
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "g.txt", "content": "g"}),
            text_step("done"),
        ]
    )
    await harness_world.run(llm, "go")

    assert len(llm.received[1]) > len(llm.received[0])
