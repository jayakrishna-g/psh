"""Space Assistant's execute is the ordinary shell: no allowlist, ordinary review."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from local_runtime.harness.deps import HarnessDeps
from local_runtime.manager.context import observation_only
from local_runtime.manager.shell import scratch_dir
from pydantic_ai.messages import (
    ModelResponse,
    RetryPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from tests.manager import test_manager_service as fixtures

runtime = fixtures.runtime
USER = "test-user"


@pytest.fixture
async def shell(runtime, monkeypatch):
    """Run one execute call through the built Manager agent and return what it got back."""
    await runtime.manager_thread.configure(USER, enabled=True)
    session = await runtime.manager_thread.ensure_session(USER, llm_id="test-model")
    pending: list[str] = []
    returned: list[str] = []
    verdict = ["SAFE"]

    def respond(messages, info):
        if not info.function_tools:
            return ModelResponse(parts=[TextPart(verdict[0])])  # Auto review
        results = [part for message in messages for part in message.parts
                   if isinstance(part, ToolReturnPart | RetryPromptPart)]
        if pending and not results:
            return ModelResponse(parts=[ToolCallPart("execute", {"command": pending[0]}, tool_call_id="call-1")])
        returned.extend(str(part.content) for part in results)
        return ModelResponse(parts=[TextPart("Done")])

    async def stream(messages, info):
        for part in respond(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args),
                                        tool_call_id=part.tool_call_id)}
            else:
                yield part.content

    async def model(*_args, **_kwargs):
        return FunctionModel(respond, stream_function=stream), SimpleNamespace(
            display_name="Test model", model_name="test-model", reasoning_levels=[],
            supports_reasoning=False, default_reasoning_effort=None,
        )

    async def window(*_args, **_kwargs):
        return 100_000

    async def not_custom(*_args, **_kwargs):
        return False

    async def no_fingerprint(*_args, **_kwargs):
        return None

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", not_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", no_fingerprint)
    cached = await runtime._get_or_build_agent(session["chat_id"])
    built = await cached._runtime_builder.build(owner=cached)
    deps = HarnessDeps(backend=built.backend, user_id=USER, chat_id=session["chat_id"])

    async def run(command: str) -> str:
        pending[:] = [command]
        returned.clear()
        await built.agent.run("Gather context", deps=deps)
        return "\n".join(returned)

    run.root = await runtime.manager_thread.storage_root(USER)
    run.verdict = verdict
    return run


async def test_the_manager_runs_ordinary_commands_and_writes_scratch_files(shell):
    scratch = scratch_dir(shell.root)
    await shell(f"mkdir -p {scratch}/notes && echo checked > {scratch}/notes/mr.md")
    assert (scratch / "notes" / "mr.md").read_text().strip() == "checked"
    assert "checked" in await shell(f"cat {scratch}/notes/mr.md")


async def test_progress_checks_keep_the_shell(shell):
    scratch = scratch_dir(shell.root)
    token = observation_only.set(True)
    try:
        await shell(f"echo seen > {scratch}/check.md")
    finally:
        observation_only.reset(token)
    assert (scratch / "check.md").read_text().strip() == "seen"


@pytest.mark.usefixtures("outside_is_not_scratch")
async def test_a_write_outside_the_workspace_waits_for_review(shell):
    shell.verdict[0] = "UNSAFE: writes outside the scratch folder"
    outside = shell.root.parent / "outside.md"
    await shell(f"echo leaked > {outside}")
    assert not outside.exists(), "A rejected review leaves the command for the user to approve"
