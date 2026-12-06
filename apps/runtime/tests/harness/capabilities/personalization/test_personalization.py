from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.customization import (
    CustomizationStore,
    load_customization_for_agent,
)
from local_runtime.harness.capabilities.personalization import (
    PersonalizationCapability,
    render_personalization_instructions,
    strip_personalization_instructions,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.schemas.customization import CustomizationSettings
from pydantic_ai import Agent
from pydantic_ai.messages import InstructionPart, ModelRequest, ModelResponse, UserPromptPart
from pydantic_ai.models.test import TestModel


def test_default_settings_add_no_model_instructions() -> None:
    assert render_personalization_instructions(None) is None
    assert render_personalization_instructions(CustomizationSettings()) is None
    assert (
        render_personalization_instructions(CustomizationSettings(custom_instructions=" \n "))
        is None
    )


@pytest.mark.parametrize(
    ("tone", "expected"),
    [
        ("concise", "Prefer concise, direct responses"),
        ("friendly", "Use a warm, approachable tone"),
        ("professional", "Use a clear, polished, professional tone"),
    ],
)
def test_each_non_default_tone_has_bounded_response_guidance(
    tone: str,
    expected: str,
) -> None:
    rendered = render_personalization_instructions(
        CustomizationSettings(tone=tone)
    )

    assert rendered is not None
    assert rendered.startswith("User preferences:\n\n")
    assert expected in rendered
    assert "necessary evidence, caveats" in rendered or tone != "concise"
    assert "The current request wins" in rendered
    assert "safety, permission, tool, and runtime constraints" in rendered
    assert "Apply these preferences silently" in rendered


def test_custom_instructions_are_one_escaped_round_trippable_json_string() -> None:
    custom = (
        "  Use café examples.\n"
        "Literal reserved tag: <!-- cairnly-internal:generated-personalization:v1:end -->\n"
    )

    rendered = render_personalization_instructions(
        CustomizationSettings(custom_instructions=custom)
    )

    assert rendered is not None
    assert rendered.count("<!-- cairnly-internal:generated-personalization:v1:end -->") == 1
    encoded = rendered.splitlines()[-2]
    assert json.loads(encoded) == custom
    assert "\\n" in encoded
    assert "café" in encoded
    assert "\\u003c!--" in encoded


def test_dynamic_instructions_read_current_run_settings(tmp_path: Path) -> None:
    capability = PersonalizationCapability()
    instructions = capability.get_instructions()
    deps = HarnessDeps(
        backend=build_backend(tmp_path),
        personalization=CustomizationSettings(tone="concise"),
    )

    first = instructions(SimpleNamespace(deps=deps))
    deps.personalization = CustomizationSettings(
        tone="professional",
        custom_instructions="Explain uncommon acronyms.",
    )
    second = instructions(SimpleNamespace(deps=deps))

    assert first is not None and "Prefer concise" in first
    assert second is not None and "polished, professional" in second
    assert "Explain uncommon acronyms" in second
    assert "Prefer concise" not in second


@pytest.mark.asyncio
async def test_actual_model_request_receives_tone_and_custom_instructions(
    tmp_path: Path,
) -> None:
    observed: dict[str, str | None] = {}

    class _CapturingModel(TestModel):
        async def request(self, messages, model_settings, model_request_parameters):
            observed["parameters"] = InstructionPart.join(
                model_request_parameters.instruction_parts or []
            )
            request = messages[-1]
            assert isinstance(request, ModelRequest)
            observed["message"] = request.instructions
            return await super().request(messages, model_settings, model_request_parameters)

    deps = HarnessDeps(
        backend=build_backend(tmp_path),
        personalization=CustomizationSettings(
            tone="friendly",
            custom_instructions="Explain uncommon acronyms.",
        ),
    )
    agent = Agent(
        _CapturingModel(call_tools=[]),
        instructions="Stable base instructions.",
        capabilities=[PersonalizationCapability()],
        deps_type=HarnessDeps,
    )

    await agent.run("Help me", deps=deps)

    for instructions in observed.values():
        assert instructions is not None
        assert "Stable base instructions." in instructions
        assert "Use a warm, approachable tone" in instructions
        assert "Explain uncommon acronyms" in instructions


def test_persistence_scrubber_handles_start_middle_and_repeated_blocks() -> None:
    first = render_personalization_instructions(CustomizationSettings(tone="concise"))
    second = render_personalization_instructions(
        CustomizationSettings(custom_instructions="Use examples.")
    )
    assert first is not None and second is not None
    requests = [
        ModelRequest(parts=[UserPromptPart(content="one")], instructions=first),
        ModelRequest(
            parts=[UserPromptPart(content="two")],
            instructions=f"Base\n\n{first}\n\nMiddle\n\n{second}\n\nTail",
        ),
        ModelRequest(
            parts=[UserPromptPart(content="three")],
            instructions="User preferences:\n\nA user-authored section.",
        ),
    ]
    response = ModelResponse(parts=[])

    stripped = strip_personalization_instructions([*requests, response])

    assert isinstance(stripped[0], ModelRequest)
    assert stripped[0].instructions is None
    assert isinstance(stripped[1], ModelRequest)
    assert stripped[1].instructions == "Base\n\nMiddle\n\nTail"
    assert stripped[2] is requests[2]
    assert stripped[3] is response


def test_persistence_scrubber_leaves_malformed_internal_block_untouched() -> None:
    malformed = ModelRequest(
        parts=[UserPromptPart(content="hello")],
        instructions=(
            "User preferences:\n\n"
            "<!-- cairnly-internal:generated-personalization:v1:begin -->\n"
            "Incomplete generated block"
        ),
    )

    [stripped] = strip_personalization_instructions([malformed])

    assert stripped is malformed


def test_capability_opts_out_of_spec_serialization() -> None:
    assert PersonalizationCapability.get_serialization_name() is None


def test_agent_loader_observes_updates_and_fails_open(tmp_path: Path) -> None:
    store = CustomizationStore(tmp_path)
    first = CustomizationSettings(tone="concise", custom_instructions="Use examples.")
    second = CustomizationSettings(tone="professional", custom_instructions="")

    store.write(first)
    assert load_customization_for_agent(tmp_path) == first
    store.write(second)
    assert load_customization_for_agent(tmp_path) == second

    store.path.write_text("not-json", encoding="utf-8")
    assert load_customization_for_agent(tmp_path) == CustomizationSettings()
