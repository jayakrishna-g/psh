"""Recover a child's interrupted model step without repeating its completed tools."""

import asyncio
import json
import shlex
import sys
from copy import deepcopy

import httpx2
import pytest
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.llm.clients import OpenAICompatibleLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import (
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    make_llm_http_client,
    observe_llm_http_retries,
)
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from openai import APIConnectionError
from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel


@pytest.fixture(autouse=True)
def reachable_test_provider(monkeypatch):
    async def reachable(_endpoint):
        return True

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.runner.endpoint_reachable",
        reachable,
        raising=False,
    )


async def _delegate(tmp_path, child_model, profile="general-purpose", descriptions=None):
    task_results = []

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": description,
                            "prompt": description,
                            "subagent_type": profile,
                        },
                        tool_call_id=f"task-{index}",
                    )
                    for index, description in enumerate(
                        descriptions or ["Run the command and report"]
                    )
                ]
            )
        task_results.extend(
            p.content for m in messages for p in m.parts if isinstance(p, ToolReturnPart)
        )
        return ModelResponse(parts=[TextPart("parent finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="dangerous-edit",
            workspace_root=tmp_path,
            subagent_model=child_model,
            context_window=100000,
        )
    )
    builder.add_subagents()
    result = await Agent(FunctionModel(parent), capabilities=builder.capabilities).run(
        "Delegate the command", deps=HarnessDeps(backend=build_backend(tmp_path))
    )
    assert result.output == "parent finished"
    return task_results


@pytest.mark.parametrize("profile", ["general-purpose", "Test_Runner"])
async def test_child_retries_connection_failure_without_repeating_command(tmp_path, profile):
    profile_path = tmp_path / ".cairnly/agents/Test_Runner.agent.md"
    profile_path.parent.mkdir(parents=True)
    profile_path.write_text("---\ndescription: Runs tests\n---\nRun the requested command.")
    command = (
        f"{shlex.quote(sys.executable)} -c "
        '"from pathlib import Path; '
        "p = Path('proof.txt'); "
        "p.write_text((p.read_text() if p.exists() else '') + 'ran\\n'); "
        "print('command finished')\""
    )
    child_requests = []

    def child(messages, info):
        child_requests.append(deepcopy(messages))
        if len(child_requests) == 1:
            return ModelResponse(parts=[ToolCallPart("execute", {"command": command})])
        if len(child_requests) == 2:
            raise APIConnectionError(request=httpx2.Request("POST", "https://provider.test"))
        return ModelResponse(parts=[TextPart("child finished")])

    task_results = await _delegate(tmp_path, FunctionModel(child), profile)

    assert task_results == ["child finished"]
    assert len(child_requests) == 3
    assert (tmp_path / "proof.txt").read_text() == "ran\n"
    assert any(
        isinstance(p, ToolReturnPart) and "command finished" in str(p.content)
        for m in child_requests[-1]
        for p in m.parts
    )


async def _no_sleep(_delay):
    pass


@pytest.mark.parametrize("exhausted", [False, True])
async def test_stream_and_transport_retries_share_child_budget_not_parent(tmp_path, exhausted):
    requests = []
    parent_retries = []

    async def observe_parent_retry(event):
        parent_retries.append(event)

    def chunk(content, finish_reason=None):
        data = {
            "id": "test",
            "model": "test",
            "created": 1,
            "object": "chat.completion.chunk",
            "choices": [
                {"index": 0, "delta": {"content": content}, "finish_reason": finish_reason}
            ],
        }
        return f"data: {json.dumps(data)}\n\n".encode()

    class Stream(httpx2.AsyncByteStream):
        def __init__(self, fail):
            self.fail = fail

        async def __aiter__(self):
            yield chunk("discard partial reply" if self.fail else "child finished")
            if self.fail:
                raise httpx2.ReadError("response connection dropped")
            yield chunk("", "stop")
            yield b"data: [DONE]\n\n"

    async def respond(request):
        requests.append(json.loads(request.content))
        if len(requests) in {1, 3} or (exhausted and len(requests) == 5):
            raise httpx2.ConnectError("temporary connection failure", request=request)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=Stream(exhausted or len(requests) < 5),
        )

    async def reject_parent_send(request, attempt):
        raise AssertionError("Child request used the parent's durable checkpoint")

    parent_budget = LlmRequestAttemptBudget(attempts=4, before_send=reject_parent_send)
    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(respond), sleep=_no_sleep
    ) as client:
        model = OpenAICompatibleLlmClient(http_client_factory=lambda _: client).build_model(
            LlmProviderConfig(
                id="openai", kind="openai", display_name="test", api_key="test-key", models=[]
            ),
            LlmModelConfig(llm_id="openai:test", model_name="test"),
            provider_preset("openai"),
        )
        with (
            bind_llm_attempt_budget(parent_budget),
            observe_llm_http_retries(observe_parent_retry),
        ):
            results = await _delegate(tmp_path, model)

    assert len(requests) == 5
    assert all(request == requests[0] for request in requests)
    assert parent_budget.attempts == 4
    assert parent_retries == []
    if exhausted:
        assert len(results) == 1
        assert "Error executing task" in results[0]
    else:
        assert results == ["child finished"]


async def test_exhausted_sibling_does_not_fail_recoverable_child(tmp_path):
    exhausted = asyncio.Event()
    sends = []
    slow_calls = 0

    async def respond(request):
        sends.append(request.url.path)
        return httpx2.Response(503 if request.url.path == "/fail" else 200)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(respond), sleep=_no_sleep
    ) as client:

        async def child(messages, info):
            nonlocal slow_calls
            if "exhaust this child" in str(messages):
                try:
                    await client.post("https://provider.test/fail")
                finally:
                    exhausted.set()
            else:
                slow_calls += 1
                if slow_calls == 1:
                    await exhausted.wait()
                    raise httpx2.ReadTimeout("temporary stream interruption")
                await client.post("https://provider.test/success")
                return ModelResponse(parts=[TextPart("slow child recovered")])

        results = await _delegate(
            tmp_path,
            FunctionModel(child),
            descriptions=[
                "recover this child",
                "exhaust this child",
            ],
        )

    assert sends.count("/fail") == 5
    assert sends.count("/success") == 1
    assert slow_calls == 2
    assert "slow child recovered" in results
    assert sum("Error executing task" in result for result in results) == 1


async def test_cancel_during_child_recovery_stops_without_another_request(tmp_path):
    started = asyncio.Event()
    calls = 0

    async def child(messages, info):
        nonlocal calls
        calls += 1
        started.set()
        raise httpx2.ReadTimeout("stream interruption")

    task = asyncio.create_task(_delegate(tmp_path, FunctionModel(child)))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    assert calls == 1


async def test_child_waits_offline_without_spending_send_budget(tmp_path, monkeypatch):
    from local_runtime.harness.capabilities.subagent import runner

    probes = 0
    sends = 0
    events = []

    async def probe(_endpoint):
        nonlocal probes
        probes += 1
        return probes > 6

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(runner, "endpoint_reachable", probe)
    monkeypatch.setattr(runner, "connection_wait_sleep", _no_sleep, raising=False)
    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    async def respond(request):
        nonlocal sends
        sends += 1
        if sends == 1:
            raise httpx2.ConnectError("offline", request=request)
        return httpx2.Response(200)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(respond), sleep=_no_sleep
    ) as client:

        async def child(messages, info):
            await client.post("https://provider.test/model")
            return ModelResponse(parts=[TextPart("child recovered")])

        assert await _delegate(tmp_path, FunctionModel(child)) == ["child recovered"]

    assert probes == 7
    assert sends == 2
    assert any(e.get("status") == "waiting_for_connection" for e in events)
    assert not any(e["kind"] == "task_error" for e in events)


async def test_sync_child_error_is_not_a_completed_ui_task(tmp_path, monkeypatch):
    from pydantic_ai.exceptions import ModelHTTPError

    events = []

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    def child(messages, info):
        raise ModelHTTPError(401, "test", {"error": "authentication failed"})

    result = await _delegate(tmp_path, FunctionModel(child))
    assert "Error executing task" in result[0]
    assert any(e["kind"] == "task_error" for e in events)
    assert not any(e["kind"] == "task_completed" for e in events)


@pytest.mark.parametrize("cancel", [False, True])
async def test_parent_owns_async_child_lifetime(tmp_path, cancel):
    started = asyncio.Event()
    finish = asyncio.Event()
    stopped = asyncio.Event()

    async def child(messages, info):
        started.set()
        try:
            await finish.wait()
            return ModelResponse(parts=[TextPart("child finished")])
        finally:
            stopped.set()

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {
                            "description": "Wait",
                            "prompt": "Wait",
                            "subagent_type": "general-purpose",
                        },
                    )
                ]
            )
        return ModelResponse(parts=[TextPart("parent finished")])

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="plan", workspace_root=tmp_path, subagent_model=FunctionModel(child)
        )
    )
    builder.add_subagents()
    run = asyncio.create_task(
        Agent(FunctionModel(parent), capabilities=builder.capabilities).run(
            "Delegate", deps=HarnessDeps(backend=build_backend(tmp_path))
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 5)
        await asyncio.sleep(0)
        assert not run.done(), "Parent closed the turn while its child was still active"
        if cancel:
            run.cancel()
            with pytest.raises(asyncio.CancelledError):
                await run
        else:
            finish.set()
            await asyncio.wait_for(run, 5)
        assert stopped.is_set()
    finally:
        finish.set()
        run.cancel()
        await asyncio.gather(run, return_exceptions=True)


async def test_child_is_running_again_once_transport_retry_is_sent(tmp_path, monkeypatch):
    events = []
    statuses_after_retry = []

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    async def respond(request):
        sends = sum(e.get("status") == "retrying" for e in events)
        return httpx2.Response(503 if sends == 0 else 200)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(respond), sleep=_no_sleep
    ) as client:

        async def child(messages, info):
            await client.post("https://provider.test/model")
            # The rest of this request, e.g. a long streamed reply.
            statuses_after_retry.extend(
                e.get("status") for e in events if e["kind"] == "task_status"
            )
            return ModelResponse(parts=[TextPart("child recovered")])

        assert await _delegate(tmp_path, FunctionModel(child)) == ["child recovered"]

    assert statuses_after_retry == ["retrying", "running"]
    retrying = next(e for e in events if e.get("status") == "retrying")
    assert (retrying["retry_attempt"], retrying["max_retries"]) == (1, 4)


async def test_child_connection_wait_is_bounded(tmp_path, monkeypatch):
    from local_runtime.harness.capabilities.subagent import runner

    sends = 0
    events = []

    async def slow_failed_probe(_endpoint):
        await asyncio.sleep(0.2)
        return False

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(runner, "endpoint_reachable", slow_failed_probe)
    monkeypatch.setattr(runner, "CHILD_CONNECTION_WAIT_SECONDS", 0.05)
    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    async def respond(request):
        nonlocal sends
        sends += 1
        raise httpx2.ConnectError("unresolvable host", request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(respond), sleep=_no_sleep
    ) as client:

        async def child(messages, info):
            await client.post("https://provider.test/model")
            return ModelResponse(parts=[TextPart("unreachable")])

        results = await asyncio.wait_for(_delegate(tmp_path, FunctionModel(child)), 5)

    assert "Error executing task" in results[0]
    assert sends == 1
    error = next(e["error"] for e in events if e["kind"] == "task_error")
    assert "unreachable" in error


async def test_rejected_delegation_appears_as_failed_task(tmp_path, monkeypatch):
    events = []
    calls = 0

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    def child(messages, info):
        nonlocal calls
        calls += 1
        return ModelResponse(parts=[TextPart("unexpected")])

    results = await _delegate(tmp_path, FunctionModel(child), profile="missing-profile")

    assert calls == 0
    assert "Unknown subagent" in results[0]
    assert [e["kind"] for e in events] == ["task_started", "task_error"]
    assert events[0]["subagent_type"] == "missing-profile"
    assert events[0]["parent_tool_call_id"] == "task-0"
    assert "Unknown subagent" in events[1]["error"]


async def test_approval_before_delegation_is_not_a_failed_task(tmp_path, monkeypatch):
    from local_runtime.harness.capabilities.subagent.capability import (
        SubAgentTracingCapability,
    )
    from local_runtime.harness.capabilities.subagent.provider import (
        RuntimeSubAgentCapability,
        build_general_purpose_subagent,
    )
    from pydantic_ai import DeferredToolRequests, DeferredToolResults

    events = []

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )

    class EscalatedDelegation(RuntimeSubAgentCapability):
        def get_toolset(self):
            # Stands in for Auto review escalating the task call to the user.
            return (
                super()
                .get_toolset()
                .approval_required(lambda ctx, tool_def, args: tool_def.name == "subagent")
            )

    child = FunctionModel(lambda messages, info: ModelResponse(parts=[TextPart("child done")]))

    def parent(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "subagent",
                        {"description": "Check", "prompt": "Check", "subagent_type": "general-purpose"},
                        tool_call_id="task-call",
                    )
                ]
            )
        return ModelResponse(parts=[TextPart("parent finished")])

    agent = Agent(
        FunctionModel(parent),
        capabilities=[
            EscalatedDelegation(
                default_model=child,
                include_general_purpose=False,
                subagents=[
                    build_general_purpose_subagent(
                        subagent_model=child, context_window=None, compact_threshold=0.85
                    )
                ],
                max_nesting_depth=2,
            ),
            SubAgentTracingCapability(),
        ],
        output_type=[str, DeferredToolRequests],
    )
    deps = HarnessDeps(backend=build_backend(tmp_path))

    paused = await agent.run("Delegate", deps=deps)
    assert isinstance(paused.output, DeferredToolRequests)
    assert events == []
    result = await agent.run(
        message_history=paused.all_messages(),
        deferred_tool_results=DeferredToolResults(approvals={"task-call": True}),
        deps=deps,
    )

    assert result.output == "parent finished"
    lifecycle = [e["kind"] for e in events if e["kind"].startswith("task_")]
    assert lifecycle == ["task_started", "task_completed"]


async def test_detached_child_activity_follows_newest_text_and_keeps_rollback_offsets(monkeypatch):
    from types import SimpleNamespace

    from local_runtime.harness.capabilities.subagent import events

    monkeypatch.setattr(events, "MAX_ACTIVITY_TEXT_CHARS", 10)
    handle = SimpleNamespace(activity={}, detached=True)
    task_token = events._current_subagent_task_id.set("child")
    handle_token = events._current_subagent_handle.set(handle)
    try:
        await events.emit_subagent({"kind": "text_delta", "text": "0123456789"})
        await events.emit_subagent({"kind": "request_started"})
        await events.emit_subagent({"kind": "text_delta", "text": "abcdef"})
        record = handle.activity["child"]
        # The snapshot keeps streaming past the cap instead of freezing.
        assert record["text"] == "6789abcdef"
        await events.emit_subagent({"kind": "request_rollback"})
        assert record["text"] == "6789"
        # Task-state polls detect each change through this counter.
        assert handle.activity_revision == 4
    finally:
        events._current_subagent_handle.reset(handle_token)
        events._current_subagent_task_id.reset(task_token)


async def test_detached_child_activity_keeps_the_beginning_of_a_long_final_result(monkeypatch):
    from types import SimpleNamespace

    from local_runtime.harness.capabilities.subagent import events

    handle = SimpleNamespace(activity={}, detached=True)
    task_token = events._current_subagent_task_id.set("child")
    handle_token = events._current_subagent_handle.set(handle)
    result = "".join(f"line {index:05d}\n" for index in range(4_550))
    assert len(result) > events.MAX_ACTIVITY_TEXT_CHARS
    try:
        await events.emit_subagent({"kind": "task_completed", "output": result, "error": result})
        record = handle.activity["child"]
        # Clients holding the streamed result keep it when a preview is its prefix.
        assert record["output"] == result[: events.MAX_ACTIVITY_TEXT_CHARS]
        assert record["error"] == result[: events.MAX_ACTIVITY_TEXT_CHARS]
    finally:
        events._current_subagent_handle.reset(handle_token)
        events._current_subagent_task_id.reset(task_token)
