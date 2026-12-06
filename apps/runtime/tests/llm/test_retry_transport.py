from __future__ import annotations

import asyncio
import json

import httpx2
import pytest
from local_runtime.llm.clients import AnthropicLlmClient, OpenAICompatibleLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import (
    LLM_HTTP_CONNECT_MIN_WAIT_SECONDS,
    LLM_HTTP_MAX_ATTEMPTS,
    LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
    LlmHttpRetryEvent,
    LlmHttpRetryExhaustedEvent,
    LlmHttpRetryObserverEvent,
    make_llm_http_client,
    observe_llm_http_retries,
)
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from pydantic_ai.exceptions import UserError
from pydantic_ai.messages import (
    BinaryContent,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    SystemPromptPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters


async def _no_sleep(_delay: float) -> None:
    return None


@pytest.mark.asyncio
async def test_llm_request_uses_bounded_upload_and_read_timeouts() -> None:
    """Give large chat uploads time to finish while keeping each phase bounded.

    Heartbeats begin only after upstream headers. Until startup and stream-idle
    deadlines are separate, both phases share this temporary five-minute limit.
    """
    timeouts: list[dict[str, float | None]] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        timeouts.append(request.extensions["timeout"])
        return httpx2.Response(200, request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler)
    ) as client:
        response = await client.post(
            "https://provider.test/v1/chat/completions",
            json={"model": "test", "messages": [{"role": "user", "content": "Hello"}]},
        )

    assert response.status_code == 200
    assert timeouts == [{"read": 300.0, "connect": 10.0, "write": 120.0, "pool": 30.0}]


@pytest.mark.asyncio
async def test_transient_status_retries_with_one_bounded_budget() -> None:
    calls = 0
    retries: list[LlmHttpRetryEvent] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        status = 503 if calls < 5 else 200
        return httpx2.Response(status, request=request)

    async def record_retry(event: LlmHttpRetryEvent) -> None:
        retries.append(event)

    with observe_llm_http_retries(record_retry):
        async with make_llm_http_client(
            wrapped_transport=httpx2.MockTransport(handler),
            sleep=_no_sleep,
        ) as client:
            response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == 200
    assert calls == 5
    assert [(event.retry_number, event.max_retries, event.reason) for event in retries] == [
        (1, 4, "http_503"),
        (2, 4, "http_503"),
        (3, 4, "http_503"),
        (4, 4, "http_503"),
    ]


@pytest.mark.asyncio
async def test_retry_observers_are_isolated_between_concurrent_model_requests() -> None:
    async def run_request(label: str) -> list[str]:
        calls = 0
        observed: list[str] = []

        async def handler(request: httpx2.Request) -> httpx2.Response:
            nonlocal calls
            calls += 1
            return httpx2.Response(503 if calls == 1 else 200, request=request)

        async def observe(_event: LlmHttpRetryEvent) -> None:
            observed.append(label)

        with observe_llm_http_retries(observe):
            async with make_llm_http_client(
                wrapped_transport=httpx2.MockTransport(handler),
                sleep=_no_sleep,
            ) as client:
                await client.get(f"https://{label}.provider.test/v1/chat/completions")
        return observed

    first, second = await asyncio.gather(run_request("first"), run_request("second"))

    assert first == ["first"]
    assert second == ["second"]


@pytest.mark.asyncio
@pytest.mark.parametrize("error_type", [httpx2.ConnectError, httpx2.WriteTimeout])
async def test_transport_failures_exhaust_the_connect_budget(
    error_type: type[httpx2.TransportError],
) -> None:
    """A refused connection is usually a network that has not come back yet
    (after a suspend, DNS fails for tens of seconds). It gets the same number
    of attempts as a status failure -- the agent's five-attempt budget is a
    contract -- but spends them over real time rather than in a couple of
    seconds. The waiting is what recovers; see the floored-backoff test."""
    calls = 0
    observed: list[LlmHttpRetryObserverEvent] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        raise error_type("provider unavailable", request=request)

    async def observe(event: LlmHttpRetryObserverEvent) -> None:
        observed.append(event)

    with observe_llm_http_retries(observe):
        async with make_llm_http_client(
            wrapped_transport=httpx2.MockTransport(handler),
            sleep=_no_sleep,
        ) as client:
            with pytest.raises(error_type):
                await client.get("https://provider.test/v1/chat/completions")

    assert calls == LLM_HTTP_MAX_ATTEMPTS
    assert [type(event) for event in observed] == [LlmHttpRetryEvent] * (
        LLM_HTTP_MAX_ATTEMPTS - 1
    ) + [LlmHttpRetryExhaustedEvent]
    exhausted = observed[-1]
    assert isinstance(exhausted, LlmHttpRetryExhaustedEvent)
    assert exhausted.total_attempts == LLM_HTTP_MAX_ATTEMPTS
    assert exhausted.max_retries == LLM_HTTP_MAX_ATTEMPTS - 1
    assert exhausted.reason == error_type.__name__


@pytest.mark.asyncio
async def test_connect_backoff_is_floored_so_the_budget_spans_real_time() -> None:
    """The regression this guards: ``wait_random_exponential`` draws from
    ``[0, ...]``, so a whole connect budget could be spent in ~2 seconds —
    faster than a Wi-Fi link comes back, which made every post-suspend run
    fail. Waits must rise and never sit near zero."""
    waits: list[float] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("provider unavailable", request=request)

    async def record_sleep(delay: float) -> None:
        waits.append(delay)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=record_sleep,
    ) as client:
        with pytest.raises(httpx2.ConnectError):
            await client.get("https://provider.test/v1/chat/completions")

    assert len(waits) == LLM_HTTP_MAX_ATTEMPTS - 1
    assert min(waits) >= LLM_HTTP_CONNECT_MIN_WAIT_SECONDS
    assert waits == sorted(waits), "backoff must not shrink between attempts"
    # Enough wall-clock for a link to renegotiate, not so much that an offline
    # machine hangs a chat for minutes. The five-attempt budget is fixed by the
    # agent contract, so this is bought with waiting, not with extra calls: the
    # run that prompted this spent its retries in about two seconds and gave up
    # while the network was still coming back.
    assert 12 <= sum(waits) <= 25


@pytest.mark.asyncio
async def test_non_retryable_final_response_does_not_report_retry_exhaustion() -> None:
    calls = 0
    observed: list[LlmHttpRetryObserverEvent] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(503 if calls < 5 else 401, request=request)

    async def observe(event: LlmHttpRetryObserverEvent) -> None:
        observed.append(event)

    with observe_llm_http_retries(observe):
        async with make_llm_http_client(
            wrapped_transport=httpx2.MockTransport(handler),
            sleep=_no_sleep,
        ) as client:
            response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == 401
    assert calls == 5
    assert len(observed) == 4
    assert all(isinstance(event, LlmHttpRetryEvent) for event in observed)


@pytest.mark.asyncio
async def test_retries_preserve_the_exact_serialized_chat_request() -> None:
    calls = 0
    request_bodies: list[bytes] = []
    request_ids: list[str | None] = []
    payload = {
        "model": "model-1",
        "messages": [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Continue this chat."},
        ],
    }

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        request_bodies.append(await request.aread())
        request_ids.append(request.headers.get("X-Cairnly-Request-Id"))
        return httpx2.Response(503 if calls < 5 else 200, request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=_no_sleep,
    ) as client:
        response = await client.post(
            "https://provider.test/v1/chat/completions",
            json=payload,
            headers={"X-Cairnly-Request-Id": "request-1"},
        )

    assert response.status_code == 200
    assert calls == 5
    assert len(set(request_bodies)) == 1
    assert json.loads(request_bodies[0]) == payload
    assert request_ids == ["request-1"] * 5


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [400, 401, 403, 404, 500])
async def test_non_transient_status_is_not_retried(status_code: int) -> None:
    calls = 0

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(status_code, request=request)

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=_no_sleep,
    ) as client:
        response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == status_code
    assert calls == 1


@pytest.mark.asyncio
async def test_non_retryable_error_type_header_skips_retry_despite_429() -> None:
    """llm-proxy stamps X-Cairnly-Error-Type on error responses; budget_exceeded
    arrives as a 429 but waiting cannot refill a spent budget."""
    calls = 0

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(
            429,
            request=request,
            headers={"X-Cairnly-Error-Type": "budget_exceeded"},
        )

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=_no_sleep,
    ) as client:
        response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == 429
    assert calls == 1


@pytest.mark.asyncio
async def test_plain_rate_limit_with_error_type_header_is_still_retried() -> None:
    """The header only vetoes the non-retryable types — an ordinary
    rate_limit_error keeps the full backoff treatment."""
    calls = 0

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if calls < 3:
            return httpx2.Response(
                429,
                request=request,
                headers={"X-Cairnly-Error-Type": "rate_limit_error"},
            )
        return httpx2.Response(200, request=request, json={"ok": True})

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=_no_sleep,
    ) as client:
        response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == 200
    assert calls == 3


@pytest.mark.asyncio
async def test_retry_after_is_honored_but_capped() -> None:
    calls = 0
    waits: list[float] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx2.Response(
                429,
                headers={"Retry-After": "60"},
                request=request,
            )
        return httpx2.Response(200, request=request)

    async def record_sleep(delay: float) -> None:
        waits.append(float(delay))

    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=record_sleep,
    ) as client:
        response = await client.get("https://provider.test/v1/chat/completions")

    assert response.status_code == 200
    assert calls == 2
    assert waits == [LLM_HTTP_MAX_RETRY_WAIT_SECONDS]


@pytest.mark.asyncio
async def test_openai_sdk_retries_are_disabled_when_transport_owns_policy() -> None:
    http_client = make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200, request=request))
    )
    client = OpenAICompatibleLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="openai",
        kind="openai",
        display_name="OpenAI",
        api_key="test-key",
        models=[],
    )
    try:
        model = client.build_model(
            provider,
            LlmModelConfig(llm_id="openai:test", model_name="test"),
            provider_preset("openai"),
        )
        assert model._provider.client.max_retries == 0
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_openai_document_capability_controls_next_request_mapping() -> None:
    http_client = make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200, request=request))
    )
    client = OpenAICompatibleLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="openai",
        kind="openai",
        display_name="OpenAI",
        api_key="test-key",
        models=[],
    )
    messages = [
        ModelResponse(
            parts=[
                ToolCallPart(
                    tool_name="read_file",
                    args={"path": "report.pdf"},
                    tool_call_id="call-pdf",
                )
            ]
        ),
        ModelRequest(
            parts=[
                ToolReturnPart(
                    tool_name="read_file",
                    tool_call_id="call-pdf",
                    content=BinaryContent(
                        data=b"%PDF-1.7\nraw-pdf",
                        media_type="application/pdf",
                    ),
                )
            ]
        ),
    ]
    try:
        guarded = client.build_model(
            provider,
            LlmModelConfig(
                llm_id="openai:guarded",
                model_name="guarded",
                supports_document_input=False,
            ),
            provider_preset("openai"),
        )
        with pytest.raises(UserError, match="does not support document input"):
            await guarded._map_messages(messages, ModelRequestParameters())

        capable = client.build_model(
            provider,
            LlmModelConfig(
                llm_id="openai:document-capable",
                model_name="document-capable",
                supports_document_input=True,
            ),
            provider_preset("openai"),
        )
        mapped = await capable._map_messages(messages, ModelRequestParameters())
        file_parts = [
            part
            for message in mapped
            for part in (message.get("content") if isinstance(message.get("content"), list) else [])
            if part.get("type") == "file"
        ]
        assert len(file_parts) == 1
        assert file_parts[0]["file"]["file_data"].startswith("data:application/pdf;base64,")
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_openai_retry_history_serializes_incomplete_tool_args_as_valid_json() -> None:
    """A malformed tool call must not poison the provider retry request."""

    http_client = make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200, request=request))
    )
    client = OpenAICompatibleLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="openai",
        kind="openai",
        display_name="OpenAI",
        api_key="test-key",
        models=[],
    )
    model = client.build_model(
        provider,
        LlmModelConfig(llm_id="openai:test", model_name="test"),
        provider_preset("openai"),
    )
    incomplete_args = '{"status": "new_id_none'
    tool_call = ToolCallPart(
        tool_name="update_status",
        args=incomplete_args,
        tool_call_id="call-incomplete",
    )
    messages = [
        ModelResponse(parts=[tool_call]),
        ModelRequest(
            parts=[
                RetryPromptPart(
                    content=[
                        {
                            "type": "json_invalid",
                            "loc": (),
                            "msg": "Invalid JSON: EOF while parsing a string",
                            "input": incomplete_args,
                        }
                    ],
                    tool_name="update_status",
                    tool_call_id="call-incomplete",
                )
            ]
        ),
    ]

    try:
        mapped = await model._map_messages(messages, ModelRequestParameters())
        valid_args = '{"status":  "new_id_none"}'
        valid_mapped = await model._map_messages(
            [
                ModelResponse(
                    parts=[
                        ToolCallPart(
                            tool_name="update_status",
                            args=valid_args,
                            tool_call_id="call-valid",
                        )
                    ]
                )
            ],
            ModelRequestParameters(),
        )
    finally:
        await http_client.aclose()

    arguments = mapped[0]["tool_calls"][0]["function"]["arguments"]
    assert json.loads(arguments) == {"INVALID_JSON": incomplete_args}
    assert mapped[1]["role"] == "tool"
    assert "json_invalid" in mapped[1]["content"]
    assert "new_id_none" in mapped[1]["content"]
    assert tool_call.args == incomplete_args
    assert valid_mapped[0]["tool_calls"][0]["function"]["arguments"] == valid_args


@pytest.mark.asyncio
async def test_openai_profile_merges_system_messages_for_strict_models() -> None:
    http_client = make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200, request=request))
    )
    client = OpenAICompatibleLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="openai",
        kind="openai",
        display_name="OpenAI",
        api_key="test-key",
        models=[],
    )
    model = client.build_model(
        provider,
        LlmModelConfig(
            llm_id="openai:strict",
            model_name="strict",
            supports_multiple_system_messages=False,
        ),
        provider_preset("openai"),
    )
    messages = [
        ModelRequest(
            parts=[
                SystemPromptPart("first"),
                SystemPromptPart("second"),
                UserPromptPart("hello"),
            ]
        )
    ]
    try:
        mapped = await model._map_messages(messages, ModelRequestParameters())
    finally:
        await http_client.aclose()

    assert [message["role"] for message in mapped] == ["system", "user"]
    assert mapped[0]["content"] == "first\n\nsecond"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("timeout", "expected"),
    [
        # google-genai's scalar (the read timeout pydantic-ai pins on it).
        (300.0, {"connect": 10.0, "read": 300.0, "write": 300.0, "pool": 30.0}),
        (5.0, {"connect": 5.0, "read": 5.0, "write": 5.0, "pool": 5.0}),
        (None, {"connect": 10.0, "read": None, "write": None, "pool": 30.0}),
        # Set phase by phase: the caller's choice.
        (
            httpx2.Timeout(60.0, connect=45.0),
            {"connect": 45.0, "read": 60.0, "write": 60.0, "pool": 60.0},
        ),
    ],
)
async def test_a_scalar_request_timeout_does_not_lengthen_connect_or_pool(
    timeout: object, expected: dict[str, float | None]
) -> None:
    seen: list[dict] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        seen.append(dict(request.extensions["timeout"]))
        return httpx2.Response(200, request=request)

    http_client = make_llm_http_client(wrapped_transport=httpx2.MockTransport(respond))
    try:
        await http_client.get("https://llm.example/v1/models", timeout=timeout)
    finally:
        await http_client.aclose()

    assert seen == [expected]


@pytest.mark.asyncio
async def test_openai_compatible_models_keep_their_own_request_shape() -> None:
    """The model's profile replaces OpenAIProvider's name-based one (pydantic-ai
    1.x semantics): a gpt-5-named model behind an OpenAI-compatible endpoint
    sends plain tool schemas, with no ``strict`` and no reasoning settings."""
    from pydantic_ai import Agent

    bodies: list[dict] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        chunk = {
            "id": "1", "object": "chat.completion.chunk", "created": 0, "model": "m",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ok"},
                         "finish_reason": "stop"}],
        }
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode(),
            request=request,
        )

    http_client = make_llm_http_client(wrapped_transport=httpx2.MockTransport(respond))
    client = OpenAICompatibleLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="custom", kind="openai", display_name="Custom", api_key="k", models=[]
    )
    model = client.build_model(
        provider, LlmModelConfig(llm_id="custom:gpt-5", model_name="gpt-5"), provider_preset("openai")
    )
    agent = Agent(model)

    @agent.tool_plain
    def search_docs(query: str) -> str:
        """Search the docs."""
        return ""

    try:
        async with agent.run_stream_events("hi") as events:
            async for _ in events:
                pass
    finally:
        await http_client.aclose()

    assert not model.profile.get("openai_supports_reasoning", False)
    assert model.profile.get("json_schema_transformer") is None
    function = bodies[0]["tools"][0]["function"]
    assert "strict" not in function
    assert function["parameters"] == {
        "additionalProperties": False,
        "properties": {"query": {"type": "string"}},
        "required": ["query"],
        "type": "object",
    }
    assert "reasoning_effort" not in bodies[0]


@pytest.mark.asyncio
async def test_anthropic_sdk_retries_are_disabled_when_transport_owns_policy() -> None:
    http_client = make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(lambda request: httpx2.Response(200, request=request))
    )
    client = AnthropicLlmClient(http_client_factory=lambda _provider_id: http_client)
    provider = LlmProviderConfig(
        id="anthropic",
        kind="anthropic",
        display_name="Anthropic",
        api_key="test-key",
        models=[],
    )
    try:
        model = client.build_model(
            provider,
            LlmModelConfig(llm_id="anthropic:test", model_name="test"),
            provider_preset("anthropic"),
        )
        assert model._provider.client.max_retries == 0
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('prefer_fallback', [False, True])
async def test_gateway_rate_limit_preserves_response_for_model_switch(prefer_fallback):
    from local_runtime.llm.retry_transport import LlmRequestAttemptBudget, bind_llm_attempt_budget
    calls = []

    async def respond(request):
        calls.append(request)
        if len(calls) < 3:
            return httpx2.Response(429, headers={'Retry-After': '0', 'X-Cairnly-Error-Type': 'rate_limit_error'},
                                  json={'error': {'type': 'rate_limit_error', 'message': 'limited'}})
        return httpx2.Response(200, json={'ok': True})

    async def no_sleep(_):
        pass

    budget = LlmRequestAttemptBudget(prefer_model_fallback=prefer_fallback)
    with bind_llm_attempt_budget(budget):
        async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(respond), sleep=no_sleep) as client:
            response = await client.post('https://model.invalid/v1/chat/completions')
    assert len(calls) == (1 if prefer_fallback else 3)
    assert response.status_code == (429 if prefer_fallback else 200)
    if prefer_fallback:
        assert response.json()['error']['type'] == 'rate_limit_error'
        assert response.headers['Retry-After'] == '0'
