from copy import deepcopy

import pytest
from local_runtime.harness.capabilities.image import ImageCapability
from pydantic_ai import Agent
from pydantic_ai.messages import (
    BinaryContent,
    FilePart,
    ImageUrl,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UploadedFile,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestContext, ModelRequestParameters
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel


@pytest.mark.asyncio
@pytest.mark.parametrize("supported", [False, True])
async def test_projection_preserves_history_and_non_images(supported):
    image = BinaryContent(b"image", media_type="image/png")
    pdf = BinaryContent(b"pdf", media_type="application/pdf")
    messages = [
        ModelRequest(
            parts=[
                UserPromptPart(
                    [
                        "Keep text",
                        image,
                        ImageUrl("https://example.com/image.png"),
                        pdf,
                        UploadedFile("file-image", provider_name="openai", media_type="image/png"),
                    ]
                )
            ]
        ),
        ModelResponse(parts=[FilePart(image), ToolCallPart("screenshot", {}, "call-1")]),
        ModelRequest(
            parts=[
                ToolReturnPart("screenshot", {"nested": [image], "text": "Keep result"}, "call-1")
            ]
        ),
    ]
    original = deepcopy(messages)
    request = ModelRequestContext(
        model=TestModel(),
        messages=messages,
        model_settings=None,
        model_request_parameters=ModelRequestParameters(),
    )
    result = ImageCapability(supported).prepare_request(request)
    assert messages == original
    if supported:
        assert result is request
        return
    prompt = result.messages[0].parts[0].content
    assert prompt[0] == "Keep text"
    assert prompt[3] is pdf
    assert all(isinstance(prompt[i], str) and "Image omitted" in prompt[i] for i in (1, 2, 4))
    assert isinstance(result.messages[1].parts[0], TextPart)
    assert result.messages[1].parts[1] == messages[1].parts[1]
    tool = result.messages[2].parts[0]
    assert tool.tool_call_id == "call-1"
    assert tool.content["text"] == "Keep result"
    assert "Image omitted" in tool.content["nested"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("supported", [False, True])
async def test_every_request_filters_prompt_and_new_tool_output(supported):
    calls = []
    image = BinaryContent(b"image", media_type="image/png")

    def respond(messages, info):
        calls.append(deepcopy(messages))
        if len(calls) == 1:
            return ModelResponse(parts=[ToolCallPart("screenshot", {}, "call-1")])
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(FunctionModel(respond), capabilities=[ImageCapability(supported)])

    @agent.tool_plain
    def screenshot() -> BinaryContent:
        return image

    result = await agent.run([image])
    assert result.output == "done"
    assert len(calls) == 2
    for messages in calls:
        prompt = next(p for m in messages for p in m.parts if isinstance(p, UserPromptPart))
        assert isinstance(prompt.content[0], BinaryContent) is supported
    tool = next(p for m in calls[1] for p in m.parts if isinstance(p, ToolReturnPart))
    assert bool(tool.files) is supported
    assert any(
        isinstance(p, UserPromptPart) and p.content[0] == image
        for m in result.all_messages()
        for p in m.parts
    )


@pytest.mark.asyncio
async def test_streaming_filters_images_and_retains_history():
    image = ImageUrl("https://example.com/image.png")

    async def stream(messages, info):
        assert messages[-1].parts[0].content == [
            "[Image omitted: this model does not support image input.]"
        ]
        yield "done"

    agent = Agent(FunctionModel(stream_function=stream), capabilities=[ImageCapability()])
    async with agent.run_stream([image]) as result:
        assert await result.get_output() == "done"
        assert result.all_messages()[0].parts[0].content == [image]


@pytest.mark.parametrize("supported", [False, True])
def test_builder_wires_model_support_to_parent_and_subagent(supported):
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )
    from subagents_pydantic_ai import SubAgentCapability

    stack = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode="edit",
                subagent_model=TestModel(),
                supports_image_input=supported,
            )
        )
        .add_standard_stack()
        .build()
        .capabilities
    )
    parent = next(c for c in stack if isinstance(c, ImageCapability))
    assert parent.supports_image_input is supported
    subagents = next(c for c in stack if isinstance(c, SubAgentCapability))
    child = next(
        c
        for c in subagents.subagents[0]["agent_kwargs"]["capabilities"]
        if isinstance(c, ImageCapability)
    )
    assert child.supports_image_input is supported


@pytest.mark.asyncio
async def test_text_model_can_ask_about_retained_image_without_forwarding_history():
    import re

    image = BinaryContent(b"selected", media_type="image/png")
    other = BinaryContent(b"other", media_type="image/png")
    vision_requests = []

    def vision(messages, info):
        vision_requests.append(messages)
        assert not info.function_tools
        prompt = messages[-1].parts[0].content
        assert prompt == ["What color is the car?", image]
        return ModelResponse(parts=[TextPart("The car is red.")])

    async def resolve():
        return FunctionModel(vision)

    def text_model(messages, info):
        last = messages[-1].parts[0]
        if isinstance(last, ToolReturnPart):
            assert "The car is red." in last.content
            return ModelResponse(parts=[TextPart("A red car.")])
        content = last.content
        assert all(isinstance(item, str) for item in content)
        ref = re.search(r"image_id=([a-f0-9]+)", content[1]).group(1)
        return ModelResponse(
            parts=[
                ToolCallPart(
                    "ask_image",
                    {
                        "image_id": ref,
                        "question": "What color is the car?",
                    },
                    "vision-call",
                )
            ]
        )

    capability = ImageCapability(image_model_factory=resolve)
    agent = Agent(FunctionModel(text_model), capabilities=[capability])
    result = await agent.run(["private unrelated context", image, other])
    assert result.output == "A red car."
    assert len(vision_requests) == 1
    assert result.all_messages()[0].parts[0].content[1] is image


def test_image_tool_only_available_when_needed_and_configured():
    async def resolve():
        return TestModel()

    assert ImageCapability().get_toolset() is None
    assert ImageCapability(True, image_model_factory=resolve).get_toolset() is None
    assert ImageCapability(image_model_factory=resolve).get_toolset() is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["missing", "provider"])
async def test_image_assistance_failure_returns_text_without_failing_chat(failure):
    import re

    image = ImageUrl("https://example.com/image.png")

    async def resolve():
        raise RuntimeError("secret provider credential")

    def respond(messages, info):
        part = messages[-1].parts[0]
        if isinstance(part, ToolReturnPart):
            assert "secret" not in part.content
            assert "unavailable" in part.content or "failed" in part.content
            return ModelResponse(parts=[TextPart("Cannot inspect this image.")])
        ref = re.search(r"image_id=([a-f0-9]+)", part.content[0]).group(1)
        return ModelResponse(
            parts=[
                ToolCallPart(
                    "ask_image",
                    {
                        "image_id": "invalid" if failure == "missing" else ref,
                        "question": "Describe it",
                    },
                    "call",
                )
            ]
        )

    result = await Agent(
        FunctionModel(respond), capabilities=[ImageCapability(image_model_factory=resolve)]
    ).run([image])
    assert result.output == "Cannot inspect this image."


def test_assisted_models_can_read_images_for_delegation():
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )
    from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability

    async def resolve():
        return TestModel()

    stack = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode="edit",
                image_model_factory=resolve,
            )
        )
        .add_standard_stack()
        .build()
        .capabilities
    )
    console = next(c for c in stack if isinstance(c, HarnessConsoleCapability))
    assert console.image_support is True
