from copy import deepcopy

import httpx2
import pytest
from local_runtime.chat.request_recovery import ModelRequestRecovery, model_fallback_reason
from pydantic_ai import Agent
from pydantic_ai.messages import ModelRequest, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from tests.agent_streams import stream_events
from cairnly_sdk.client.event_translator import StreamEventTranslator


async def no_sleep(_):
    pass


@pytest.mark.asyncio
@pytest.mark.parametrize("sdk_error", [False, True])
async def test_retry_preserves_completed_tool_and_removes_failed_response(sdk_error):
    requests = []
    executions = []

    async def model(messages, info):
        requests.append(deepcopy(messages))
        if len(requests) == 1:
            yield "Before tool"
            yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="write-1")}
        elif len(requests) == 2:
            yield "discard me"
            if sdk_error:
                from openai import APIConnectionError
                raise APIConnectionError(request=httpx2.Request("POST", "https://provider.test"))
            raise httpx2.ReadTimeout("stream stalled")
        else:
            yield "Recovered"

    agent = Agent(FunctionModel(stream_function=model))

    @agent.tool_plain
    def write_file() -> str:
        executions.append("write")
        return "file saved"

    translator = StreamEventTranslator("test")
    events = [
        event
        async for event in translator.stream(
            stream_events(agent,
                "Write a file", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
            )
        )
    ]
    assert executions == ["write"]
    assert len(requests) == 3
    assert any(
        isinstance(msg, ModelRequest)
        and any(isinstance(p, ToolReturnPart) and p.content == "file saved" for p in msg.parts)
        for msg in requests[2]
    )
    assert "discard me" not in repr(requests[2])
    content, parts = translator.build_committed_parts()
    assert "discard me" not in content
    assert "Recovered" in content
    assert "Before tool" in content
    assert sum(e["type"] == "model_request_reset" for e in events) == 1
    assert not any(e["type"] == "error" for e in events)


def test_reset_replaces_snapshot_content_even_when_empty():
    from cairnly_sdk.client.session import StreamSessionState, apply_event, state_to_snapshot

    state = StreamSessionState(chat_id="test")
    apply_event(state, "reasoning_delta", {"text": "discard"})
    apply_event(state, "text_delta", {"text": "discard"})
    apply_event(state, "model_request_reset", {"content": "", "content_parts": []})
    snapshot = state_to_snapshot(state)
    assert snapshot["assistant_content"] == ""
    assert snapshot["assistant_parts"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401, 403, 404])
async def test_permanent_errors_are_not_retried(status):
    from pydantic_ai.exceptions import ModelHTTPError

    calls = 0

    async def model(messages, info):
        nonlocal calls
        calls += 1
        raise ModelHTTPError(status, "test", {"error": {"type": "invalid_request_error"}})
        yield ""

    translator = StreamEventTranslator("test")
    agent = Agent(FunctionModel(stream_function=model))
    events = [
        e
        async for e in translator.stream(
            stream_events(agent, "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)])
        )
    ]
    assert calls == 1
    assert events[-1]["type"] == "error"


@pytest.mark.asyncio
async def test_request_retries_are_bounded():
    calls = 0

    async def model(messages, info):
        nonlocal calls
        calls += 1
        yield f"attempt {calls}"
        raise httpx2.ReadTimeout("stalled")

    translator = StreamEventTranslator("test")
    agent = Agent(FunctionModel(stream_function=model))
    events = [
        e
        async for e in translator.stream(
            stream_events(agent, "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)])
        )
    ]
    assert calls == 5
    assert sum(e["type"] == "model_request_reset" for e in events) == 4
    assert translator.build_committed_parts()[0] == "attempt 5"
    assert events[-1]["type"] == "error"


@pytest.mark.asyncio
async def test_exhausted_transport_budget_is_not_restarted():
    from local_runtime.llm.retry_transport import make_llm_http_client

    calls = 0

    async def handler(request):
        nonlocal calls
        calls += 1
        raise httpx2.ReadTimeout("headers stalled", request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=no_sleep
    ) as client:

        async def model(messages, info):
            await client.post("https://provider.test/v1/chat/completions")
            yield "unreachable"

        agent = Agent(FunctionModel(stream_function=model))
        translator = StreamEventTranslator("test")
        events = [
            e
            async for e in translator.stream(
                stream_events(agent,
                    "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
                )
            )
        ]
    assert calls == 5
    assert events[-1]["type"] == "error"


@pytest.mark.asyncio
async def test_cancel_during_backoff_stops_without_another_request():
    import asyncio

    calls = 0

    async def model(messages, info):
        nonlocal calls
        calls += 1
        yield "partial"
        raise httpx2.ReadTimeout("stalled")

    async def cancel(_):
        raise asyncio.CancelledError()

    agent = Agent(FunctionModel(stream_function=model))
    translator = StreamEventTranslator("test")
    with pytest.raises(asyncio.CancelledError):
        async for _ in translator.stream(
            stream_events(agent, "hello", capabilities=[ModelRequestRecovery(sleep=cancel)])
        ):
            pass
    assert calls == 1


@pytest.mark.asyncio
async def test_partial_reasoning_and_tool_arguments_are_discarded():
    from pydantic_ai.models.function import DeltaThinkingPart

    calls = 0
    executions = []

    async def model(messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            yield {0: DeltaThinkingPart(content="discard reasoning")}
            yield {
                1: DeltaToolCall(name="write_file", json_args='{"path":', tool_call_id="incomplete")
            }
            raise httpx2.ReadTimeout("stalled")
        yield "Recovered"

    agent = Agent(FunctionModel(stream_function=model))

    @agent.tool_plain
    def write_file(path: str) -> str:
        executions.append(path)
        return "saved"

    translator = StreamEventTranslator("test")
    events = [
        e
        async for e in translator.stream(
            stream_events(agent, "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)])
        )
    ]
    assert calls == 2
    assert executions == []
    assert "discard reasoning" not in repr(translator.build_committed_parts())
    assert "incomplete" not in repr(translator.build_committed_parts())
    assert any(e["type"] == "model_request_reset" and e["content_parts"] == [] for e in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["read_timeout", "sdk_connection", 408, 429, 500, 502, 503, 504])
@pytest.mark.parametrize("exhausted", [False, True])
async def test_real_openai_stream_failure_uses_five_attempts(failure, exhausted):
    import json

    from local_runtime.llm.clients import OpenAICompatibleLlmClient
    from local_runtime.llm.presets import provider_preset
    from local_runtime.llm.retry_transport import make_llm_http_client
    from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig

    calls = []

    class Stream(httpx2.AsyncByteStream):
        def __init__(self, fail):
            self.fail = fail

        async def __aiter__(self):
            chunk = {
                "id": "test",
                "model": "test",
                "object": "chat.completion.chunk",
                "created": 1,
                "choices": [
                    {
                        "index": 0,
                        "delta": {"content": "discard" if self.fail else "Recovered"},
                        "finish_reason": None,
                    }
                ],
            }
            yield f"data: {json.dumps(chunk)}\n\n".encode()
            if self.fail:
                if failure == "read_timeout":
                    raise httpx2.ReadTimeout("stream stalled")
                error = {
                    "cairnly_error": {
                        "status_code": failure,
                        "error_body": {
                            "error": {"type": "upstream_error", "message": "Provider unavailable"}
                        },
                    }
                }
                yield f"data: {json.dumps(error)}\n\n".encode()
                return
            chunk["choices"][0].update(delta={}, finish_reason="stop")
            yield f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()

    async def handler(request):
        calls.append(json.loads(request.content))
        if failure == "sdk_connection" and (exhausted or len(calls) < 5):
            # The real SDK wraps non-httpx send failures as APIConnectionError.
            raise ConnectionResetError("connection reset")
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=Stream(exhausted or len(calls) < 5),
        )

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=no_sleep
    ) as client:
        model = OpenAICompatibleLlmClient(http_client_factory=lambda _: client).build_model(
            LlmProviderConfig(
                id="openai", kind="openai", display_name="test", api_key="test-key", models=[]
            ),
            LlmModelConfig(llm_id="openai:test", model_name="test"),
            provider_preset("openai"),
        )
        agent = Agent(model)
        translator = StreamEventTranslator("test")
        events = [
            e
            async for e in translator.stream(
                stream_events(agent,
                    "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
                )
            )
        ]
    assert len(calls) == 5
    assert all(call == calls[0] for call in calls)
    if failure == "sdk_connection":
        # No stream was opened, so there is no partial output to roll back.
        assert translator.build_committed_parts()[0] == ("" if exhausted else "Recovered")
        assert any(e["type"] == "error" for e in events) is exhausted
        return
    assert sum(e["type"] == "model_request_reset" for e in events) == 4
    retries = [e for e in events if e.get("status") == "llm_retrying"]
    assert [e["retry_attempt"] for e in retries] == [1, 2, 3, 4]
    assert [e["message"] for e in retries] == [
        f"Model request interrupted. Retrying {attempt}/4…" for attempt in range(1, 5)
    ]
    assert all(e["max_retries"] == 4 for e in retries)
    assert [e["wait_seconds"] for e in retries] == [2, 4, 8, 8]
    assert translator.build_committed_parts()[0] == ("discard" if exhausted else "Recovered")
    assert any(e["type"] == "error" for e in events) is exhausted


def test_sdk_wrapped_read_timeout_is_retryable():
    import openai
    from local_runtime.chat.request_recovery import retryable_request_error

    request = httpx2.Request("POST", "https://provider.test")
    error = openai.APITimeoutError(request)
    error.__cause__ = httpx2.ReadTimeout("headers stalled", request=request)
    assert retryable_request_error(error)


def test_a_send_past_the_attempt_budget_counts_as_transient():
    # openai 3 no longer wraps it as APIConnectionError; it still marks a
    # request whose attempts transient failures used up (fallback-eligible).
    from local_runtime.chat.request_recovery import retryable_request_error
    from local_runtime.llm.retry_transport import LlmAttemptBudgetExhausted

    assert retryable_request_error(LlmAttemptBudgetExhausted("exhausted"))


@pytest.mark.parametrize("kind", ["budget_exceeded", "guardrail_blocked", "model_config_error"])
def test_permanent_error_types_override_transient_status(kind):
    from local_runtime.chat.request_recovery import retryable_request_error
    from pydantic_ai.exceptions import ModelHTTPError

    assert not retryable_request_error(ModelHTTPError(429, "test", {"error": {"type": kind}}))


@pytest.mark.asyncio
async def test_provider_native_tool_activity_is_not_replayed():
    from pydantic_ai.messages import NativeToolCallPart

    calls = 0

    async def model(messages, info):
        nonlocal calls
        calls += 1
        yield {
            0: NativeToolCallPart(tool_name="code_execution", args="{}", tool_call_id="native-1")
        }
        raise httpx2.ReadTimeout("provider stopped after running native tool")

    agent = Agent(FunctionModel(stream_function=model))
    translator = StreamEventTranslator("test")
    events = [
        e
        async for e in translator.stream(
            stream_events(agent, "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)])
        )
    ]
    assert calls == 1
    assert events[-1]["type"] == "error"


@pytest.mark.asyncio
async def test_transport_and_stream_retries_share_five_actual_sends():
    from local_runtime.llm.retry_transport import make_llm_http_client

    calls = 0

    async def handler(request):
        nonlocal calls
        calls += 1
        if calls % 2:
            raise httpx2.ConnectError("temporary connection failure", request=request)
        return httpx2.Response(200, request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=no_sleep
    ) as client:

        async def model(messages, info):
            await client.post("https://provider.test/v1/chat/completions")
            yield "partial"
            raise httpx2.ReadTimeout("stream interrupted")

        agent = Agent(FunctionModel(stream_function=model))
        translator = StreamEventTranslator("test")
        events = [
            e
            async for e in translator.stream(
                stream_events(agent,
                    "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
                )
            )
        ]
    assert calls == 5
    assert events[-1]["type"] == "error"


def test_recovery_status_survives_heartbeat_and_snapshot_until_model_progress():
    from cairnly_sdk.client.session import StreamSessionState, apply_event, state_to_snapshot
    from cairnly_sdk.client.ws_protocol import StreamSnapshotMessage

    state = StreamSessionState(chat_id="chat-1")
    apply_event(
        state, "status", {"status": "waiting_for_connection", "message": "Waiting for connection…"}
    )
    apply_event(state, "status", {"status": "processing", "message": "Still working..."})
    snapshot = StreamSnapshotMessage.model_validate(state_to_snapshot(state)).model_dump()
    assert snapshot["recovery_status"]["status"] == "waiting_for_connection"
    apply_event(state, "text_delta", {"text": "Connection restored"})
    assert state_to_snapshot(state)["recovery_status"] is None


@pytest.mark.asyncio
async def test_configured_native_tools_are_not_replayed_when_connection_dies_before_output():
    from local_runtime.llm.retry_transport import make_llm_http_client
    from pydantic_ai.capabilities import NativeTool
    from pydantic_ai.native_tools import CodeExecutionTool

    calls = 0

    async def handler(request):
        nonlocal calls
        calls += 1
        # A native tool may already have run upstream even when no event arrived.
        raise httpx2.ReadError("connection lost before response headers")

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler), sleep=no_sleep
    ) as client:

        async def model(messages, info):
            await client.post("https://provider.invalid")
            yield "unreachable"

        agent = Agent(
            FunctionModel(stream_function=model), capabilities=[NativeTool(CodeExecutionTool())]
        )
        events = [
            e
            async for e in StreamEventTranslator("test").stream(
                stream_events(agent,
                    "run code", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
                )
            )
        ]
    assert calls == 1
    assert events[-1]["type"] == "error"
    assert not any(e.get("status") == "llm_retrying" for e in events)


@pytest.mark.parametrize("timeout", [False, True])
@pytest.mark.parametrize("grouped", [False, True])
def test_sdk_connection_error_without_cause_is_retryable(timeout, grouped):
    import openai
    from local_runtime.chat.request_recovery import retryable_request_error

    request = httpx2.Request("POST", "https://provider.test")
    error = (
        openai.APITimeoutError(request)
        if timeout else openai.APIConnectionError(request=request)
    )
    if grouped:
        error = ExceptionGroup("model failed", [error])
    assert retryable_request_error(error)


@pytest.mark.parametrize("status,expected", [(401, False), (400, False), (503, True)])
def test_sdk_connection_wrapper_preserves_http_status_policy(status, expected):
    from local_runtime.chat.request_recovery import retryable_request_error
    from openai import APIConnectionError

    request = httpx2.Request("POST", "https://provider.test")
    error = APIConnectionError(request=request)
    error.__cause__ = httpx2.HTTPStatusError(
        "response rejected", request=request, response=httpx2.Response(status, request=request)
    )
    assert retryable_request_error(error) is expected


@pytest.mark.asyncio
async def test_sdk_wrapped_local_abort_is_not_retried_or_reported_as_connection_error():
    from local_runtime.chat.durable_model_request import RecoveryAborted
    from openai import APIConnectionError

    calls = []

    async def model(messages, info):
        calls.append(1)
        try:
            raise RecoveryAborted("Conversation was explicitly cancelled")
        except RecoveryAborted as error:
            raise APIConnectionError(request=httpx2.Request("POST", "https://provider.test")) from error
        yield "unreachable"

    events = [event async for event in StreamEventTranslator("test").stream(
        stream_events(Agent(FunctionModel(stream_function=model)),
            "hello", capabilities=[ModelRequestRecovery(sleep=no_sleep)]
        )
    )]
    assert len(calls) == 1
    error = next(event for event in events if event['type'] == 'error')
    assert error['error_type'] == 'RecoveryAborted'
    assert error['error'] == 'Conversation was explicitly cancelled'
    assert not any(event.get('status') == 'llm_retrying' for event in events)


@pytest.mark.parametrize("status,reason", [(429, "rate_limited"), (503, None)])
def test_fallback_reason_never_reads_an_unread_stream(status: int, reason: str | None) -> None:
    # openai>=3 hands the transport's exhausted-retry status error over
    # unwrapped, with its streamed body unread. Reading it raised
    # ResponseNotRead out of recovery, which skipped the model fallback and
    # replaced the real failure.
    request = httpx2.Request("POST", "https://gateway.example/v1/chat/completions")
    response = httpx2.Response(status, request=request, stream=httpx2.ByteStream(b"{}"))
    error = httpx2.HTTPStatusError("upstream failure", request=request, response=response)

    assert model_fallback_reason(error) == reason
