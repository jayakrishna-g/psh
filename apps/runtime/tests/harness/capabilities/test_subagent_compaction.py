"""Child runs compact locally, including provider overflow below the estimate."""

import asyncio

import pytest
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from pydantic_ai import Agent
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import (
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import FunctionModel


@pytest.mark.parametrize("profile", ["general-purpose", "Researcher"])
@pytest.mark.parametrize(
    "scenario", ["threshold", "overflow", "repeated", "auth", "summary_failure", "no_shrink"]
)
async def test_child_compaction_through_task(tmp_path, profile, scenario):
    from local_runtime.harness.capabilities.core.events import (
        reset_current_context_compaction_handler,
        set_current_context_compaction_handler,
    )
    profile_path = tmp_path / ".cairnly/agents/Researcher.agent.md"
    profile_path.parent.mkdir(parents=True)
    profile_path.write_text("---\ndescription: Research\n---\nRead the requested file.")
    (tmp_path / "big.txt").write_text("example content " * 1500)
    child_requests = []
    summaries = []
    task_results = []

    def model(messages, info):
        if not info.function_tools:
            summaries.append(messages)
            if scenario == "no_shrink":
                return ModelResponse(parts=[TextPart("example content " * 5000)])
            if scenario == "summary_failure":
                raise ModelHTTPError(503, "test", body="Summary unavailable")
            return ModelResponse(parts=[TextPart("Summary: file already read. Report done.")])
        child_requests.append(list(messages))
        if len(child_requests) == 1:
            return ModelResponse(parts=[ToolCallPart("read", {"path": "big.txt"})])
        if scenario == "auth":
            raise ModelHTTPError(401, "test", body="Unauthorized")
        if scenario == "repeated" or (
            scenario in {"overflow", "summary_failure", "no_shrink"} and len(child_requests) == 2
        ):
            raise ModelHTTPError(400, "test", body={"error": {"code": "context_length_exceeded"}})
        return ModelResponse(parts=[TextPart("child finished")])

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Read big.txt and report",
                            "prompt": "Read big.txt and report",
                            "subagent_type": profile,
                            "mode": "sync",
                        },
                    )
                ]
            )
        task_results.extend(
            p.content for m in messages for p in m.parts if isinstance(p, ToolReturnPart)
        )
        return ModelResponse(parts=[TextPart("parent finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="plan",
            workspace_root=tmp_path,
            subagent_model=FunctionModel(model),
            context_window=3000 if scenario == "threshold" else 100000,
        )
    )
    builder.add_console().add_subagents()
    async def parent_compaction(*args):
        raise AssertionError("Child attempted to rotate the parent history")

    token = set_current_context_compaction_handler(parent_compaction)
    try:
        result = await Agent(FunctionModel(parent), capabilities=[builder.capabilities[1]]).run(
            "Delegate reading",
            deps=HarnessDeps(backend=build_backend(tmp_path)),
        )
    finally:
        reset_current_context_compaction_handler(token)
    assert result.output == "parent finished"
    assert len(summaries) == (0 if scenario == "auth" else 1)
    assert len(child_requests) == (3 if scenario in {"overflow", "repeated"} else 2)
    if scenario in {"threshold", "overflow"}:
        assert task_results == ["child finished"]
        assert "file already read" in str(child_requests[-1])
        assert any(
            isinstance(p, UserPromptPart) and "Read big.txt" in str(p.content)
            for m in child_requests[-1]
            for p in m.parts
        )
        assert "example content" not in str(child_requests[-1])
    else:
        assert "Error executing task" in str(task_results)


@pytest.mark.parametrize("profile", ["general-purpose", "Researcher"])
@pytest.mark.parametrize("scenario", ["long_run", "tool_error"])
async def test_child_survives_long_runs_and_tool_errors(tmp_path, monkeypatch, profile, scenario):
    profile_path = tmp_path / ".cairnly/agents/Researcher.agent.md"
    profile_path.parent.mkdir(parents=True)
    profile_path.write_text("---\ndescription: Research\n---\nRead the requested file.")
    backend = build_backend(tmp_path)
    reads = []

    def read(path, offset=0, limit=2000):
        reads.append(path)
        if scenario == "tool_error" and len(reads) == 1:
            raise OSError("temporary read failure")
        return "file contents"

    monkeypatch.setattr(backend.files, "read", read)
    requests = []
    results = []
    target = 55 if scenario == "long_run" else 2

    def child(messages, info):
        requests.append(messages)
        if len(requests) <= target:
            return ModelResponse(parts=[ToolCallPart("read", {"path": "file.txt"})])
        return ModelResponse(parts=[TextPart("child finished")])

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Read and report",
                            "prompt": "Read and report",
                            "subagent_type": profile,
                            "mode": "sync",
                        },
                    )
                ]
            )
        results.extend(
            p.content for m in messages for p in m.parts if isinstance(p, ToolReturnPart)
        )
        return ModelResponse(parts=[TextPart("finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="plan",
            workspace_root=tmp_path,
            subagent_model=FunctionModel(child),
            context_window=100000,
        )
    )
    builder.add_console().add_subagents()
    await Agent(FunctionModel(parent), capabilities=[builder.capabilities[1]]).run(
        "Delegate",
        deps=HarnessDeps(backend=backend),
    )
    assert results == ["child finished"]
    assert len(reads) == target
    if scenario == "tool_error":
        assert "temporary read failure" in str(requests[-1])


async def test_cancelling_parent_stops_child(tmp_path):
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def child(messages, info):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    def parent(messages, info):
        return ModelResponse(
            parts=[
                ToolCallPart(
                    "subagent",
                    {
                        "description": "Wait for work",
                        "prompt": "Wait for work",
                        "subagent_type": "general-purpose",
                        "mode": "sync",
                    },
                )
            ]
        )

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="plan",
            workspace_root=tmp_path,
            subagent_model=FunctionModel(child),
        )
    )
    builder.add_console().add_subagents()
    agent = Agent(FunctionModel(parent), capabilities=[builder.capabilities[1]])
    task = asyncio.create_task(
        agent.run("Delegate", deps=HarnessDeps(backend=build_backend(tmp_path)))
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert stopped.is_set()
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_retry_after_compaction_reuses_the_summary(tmp_path):
    import httpx
    from openai import APIConnectionError

    (tmp_path / "big.txt").write_text("example content " * 1500)
    summaries = []
    child_requests = []
    results = []

    def model(messages, info):
        if not info.function_tools:
            summaries.append(messages)
            return ModelResponse(parts=[TextPart("Summary: file already read. Report done.")])
        child_requests.append(list(messages))
        if len(child_requests) == 1:
            return ModelResponse(parts=[ToolCallPart("read", {"path": "big.txt"})])
        if "example content" in str(messages):
            raise ModelHTTPError(400, "test", body={"error": {"code": "context_length_exceeded"}})
        if len(child_requests) == 3:
            # The compacted retry is interrupted; recovery restores the step.
            raise APIConnectionError(request=httpx.Request("POST", "https://provider.test"))
        return ModelResponse(parts=[TextPart("child finished")])

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Read big.txt and report",
                            "prompt": "Read big.txt and report",
                            "subagent_type": "general-purpose",
                            "mode": "sync",
                        },
                    )
                ]
            )
        results.extend(
            p.content for m in messages for p in m.parts if isinstance(p, ToolReturnPart)
        )
        return ModelResponse(parts=[TextPart("parent finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="plan",
            workspace_root=tmp_path,
            subagent_model=FunctionModel(model),
            context_window=100000,
        )
    )
    builder.add_console().add_subagents()
    await Agent(FunctionModel(parent), capabilities=[builder.capabilities[1]]).run(
        "Delegate reading", deps=HarnessDeps(backend=build_backend(tmp_path))
    )

    assert results == ["child finished"]
    assert len(summaries) == 1
    # Read, overflow, compacted retry, then the recovered step: no new overflow.
    assert len(child_requests) == 4
    assert "file already read" in str(child_requests[-1])
    assert "example content" not in str(child_requests[-1])
    assert any(
        isinstance(p, UserPromptPart) and "Read big.txt" in str(p.content)
        for m in child_requests[-1]
        for p in m.parts
    )
