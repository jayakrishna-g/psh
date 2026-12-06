"""Focused tests for the per-chat reasoning-effort wiring in ``runtime_builder``.

The transport decision lives in ``_reasoning_capability``:

* Every model uses pydantic-ai's portable ``Thinking`` capability, unless the
  level is outside ``Thinking``'s accepted set (a provider's own vocabulary such
  as ``max``), in which case it is sent as the provider-specific
  ``openai_reasoning_effort`` (opencode's ``reasoningEffort``) rather than
  crashing the unified effort map. Incognito and model IDs do not change this.
"""

from __future__ import annotations

from local_runtime.chat.runtime_builder import (
    ReasoningEffort,
    _reasoning_capability,
)
from pydantic_ai.capabilities import Thinking
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.settings import ModelSettings


def test_no_capability_when_thinking_off() -> None:
    assert _reasoning_capability(None, llm_id="private-kimi", incognito=True) is None
    assert _reasoning_capability("", llm_id="openai:gpt-4o", incognito=False) is None


def test_incognito_chat_follows_the_same_rules() -> None:
    cap = _reasoning_capability("max", llm_id="private-glm", incognito=True)
    assert isinstance(cap, ReasoningEffort)
    assert cap.effort == "max"
    cap = _reasoning_capability("high", llm_id="private-glm", incognito=True)
    assert isinstance(cap, Thinking)
    assert cap.effort == "high"


def test_generic_model_uses_unified_thinking() -> None:
    for level in ("low", "medium", "high", "minimal", "xhigh"):
        cap = _reasoning_capability(level, llm_id="openai:gpt-4o", incognito=False)
        assert isinstance(cap, Thinking), f"expected Thinking for {level!r}"
        assert cap.effort == level


def test_generic_model_with_custom_level_falls_back_to_provider_specific() -> None:
    # ``max`` is not a unified ThinkingLevel, so a model configured with
    # it must not raise — it transmits provider-specific instead.
    cap = _reasoning_capability("max", llm_id="openai:gpt-4o", incognito=False)
    assert isinstance(cap, ReasoningEffort)
    assert cap.effort == "max"


def test_reasoning_effort_sets_provider_specific_setting() -> None:
    assert dict(ReasoningEffort(effort="low").get_model_settings()) == {
        "openai_reasoning_effort": "low"
    }
    assert dict(ReasoningEffort(effort="max").get_model_settings()) == {
        "openai_reasoning_effort": "max"
    }


def test_max_reaches_openai_request_as_reasoning_effort() -> None:
    """``openai_reasoning_effort='max'`` bypasses the unified
    ``OPENAI_REASONING_EFFORT_MAP`` (which has no ``max``) and is returned verbatim
    for the request's ``reasoning_effort`` field."""
    model = OpenAIChatModel("gpt-4o", provider=OpenAIProvider(api_key="test"))
    settings = ReasoningEffort(effort="max").get_model_settings()
    params = ModelRequestParameters(thinking=None)
    assert model._translate_thinking(settings, params) == "max"

    # Sanity: the unified path still raises for ``max`` — the reason such levels use
    # the provider-specific setting.
    try:
        model._translate_thinking(ModelSettings(), ModelRequestParameters(thinking="max"))
        raise AssertionError("expected KeyError for unified thinking='max'")
    except KeyError:
        pass


def test_catalog_effort_default_and_user_override() -> None:
    for incognito in (False, True):
        cap = _reasoning_capability(None, llm_id="test", incognito=incognito, default_reasoning_effort="high")
        assert cap.effort == "high"
        cap = _reasoning_capability("low", llm_id="test", incognito=incognito, default_reasoning_effort="high")
        assert cap.effort == "low"


def test_unsupported_effort_uses_target_model_default():
    cap = _reasoning_capability('max', llm_id='cairnly-work', incognito=False,
        default_reasoning_effort='xhigh', reasoning_levels=['low','medium','xhigh'])
    assert cap.effort == 'xhigh'
    cap = _reasoning_capability('low', llm_id='cairnly-work', incognito=False,
        default_reasoning_effort='xhigh', reasoning_levels=['low','medium','xhigh'])
    assert cap.effort == 'low'


async def test_effort_passed_as_run_capability_reaches_the_model_request() -> None:
    """The ChatAgent applies the effort per run (``capabilities=`` on the run),
    so one built Agent serves every thinking level. Pin that a run capability's
    model settings land on the actual request, and that the next run on the
    SAME Agent sees a different level."""
    from local_runtime.chat.runtime_builder import ReasoningProfile
    from pydantic_ai import Agent
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import AgentInfo, FunctionModel

    seen: list[object] = []

    def respond(_messages: list, info: AgentInfo) -> ModelResponse:
        seen.append((info.model_settings or {}).get("openai_reasoning_effort"))
        return ModelResponse(parts=[TextPart("ok")])

    async def stream(_messages: list, info: AgentInfo):
        seen.append((info.model_settings or {}).get("openai_reasoning_effort"))
        yield "ok"

    agent = Agent(FunctionModel(respond, stream_function=stream))
    profile = ReasoningProfile(llm_id="private-kimi", incognito=False)

    for level in ("max", "ultra"):
        async with agent.run_stream_events("hi", capabilities=[profile.capability(level)]) as events:
            async for _ in events:
                pass

    assert seen == ["max", "ultra"]
