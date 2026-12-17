import json

import httpx2
import pytest
from local_runtime.chat.durable_model_request import DurableModelRequest, RecoveryAborted
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore
from pydantic_ai.messages import ModelRequest, UserPromptPart
from tests.agent_streams import stream_events


def checkpoint():
    return RecoveryCheckpoint(
        request_id="request-1",
        chat_id="chat-1",
        workspace_id="workspace-1",
        user_message_id="user-1",
        llm_id="model-1",
        history_revision="revision-1",
        payload={"pre_turn_count": 0},
    )


@pytest.mark.asyncio
async def test_planned_fallback_survives_restart_and_uses_alternate_budget(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["psh-work", "psh-coding"])
    original = checkpoint().model_copy(
        update={
            "llm_id": "psh-work",
            "attempts": 5,
            "state": "sending",
            "claimed_by": "old-runtime",
            "payload": {"messages": [], "model_identity": {"provider": "gateway", "model": "psh-work"}},
        }
    )
    await store.create(original)
    planned = await store.begin_fallback("chat-1", "request-1", "old-runtime", observed_transient_failure=True)
    await store.reconcile_startup()
    claimed = await store.claim("chat-1", planned.request_id, "new-runtime")
    assert claimed.state == "switching_model"
    journal = DurableModelRequest(store, claimed, owner="new-runtime", resumed=True)
    await journal.prepare([], model_identity={"provider": "gateway", "model": "psh-coding"})
    await journal.before_send(httpx2.Request("POST", "https://model.invalid/v1/chat"), 1)
    saved = await store.get("chat-1")
    assert saved.attempts == 1
    assert saved.llm_id == "psh-coding"
    assert saved.payload["fallback_from"] == "psh-work"
    assert saved.payload["model_identity"]["model"] == "psh-coding"


@pytest.mark.asyncio
async def test_exhausted_transient_model_request_plans_one_durable_fallback(tmp_path):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.llm.retry_transport import make_llm_http_client
    from pydantic_ai import Agent
    from pydantic_ai.models.function import FunctionModel

    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["psh-work"])
    sends = []

    async def no_sleep(_):
        pass

    async def reachable(_):
        return True

    async def transport(request):
        sends.append(request)
        return httpx2.Response(200)

    def journal_factory():
        return DurableModelRequest(
            store,
            checkpoint().model_copy(update={"llm_id": "psh-coding"}),
            owner="runtime",
            probe=reachable,
            sleep=no_sleep,
        )

    recovery = ModelRequestRecovery(journal_factory=journal_factory, sleep=no_sleep)
    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(transport)) as client:

        async def model(messages, info):
            await client.post("https://model.invalid/v1/chat")
            yield "partial"
            raise httpx2.ReadTimeout("no model response")

        agent = Agent(FunctionModel(stream_function=model), capabilities=[recovery])
        with pytest.raises(httpx2.ReadTimeout):
            await agent.run("hello")
    assert len(sends) == 5
    saved = await store.get("chat-1")
    assert saved.state == "switching_model"
    assert saved.llm_id == "psh-work"
    assert recovery.fallback_record.request_id == saved.request_id


@pytest.mark.asyncio
async def test_restart_rejects_changed_upstream_model_before_preparing_replay(tmp_path):
    store = RecoveryStore(tmp_path)
    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1")
    await journal.prepare([], model_identity={"provider": "openai", "model": "old-model"})
    await store.reconcile_startup()
    claimed = await store.claim("chat-1", "request-1", "runtime-2")
    resumed = DurableModelRequest(store, claimed, owner="runtime-2", resumed=True)
    with pytest.raises(RecoveryAborted, match="model"):
        await resumed.prepare([], model_identity={"provider": "openai", "model": "new-model"})
    saved = await store.get("chat-1")
    assert saved.state == "superseded"
    assert saved.attempts == 0


@pytest.mark.asyncio
async def test_restart_does_not_replay_pending_prompt_to_changed_provider_endpoint(tmp_path):
    store = RecoveryStore(tmp_path)
    record = checkpoint().model_copy(
        update={
            "endpoint": "https://old-provider.invalid/v1/chat",
            "attempts": 1,
            "state": "sending",
            "claimed_by": "runtime-2",
        }
    )
    await store.create(record)
    journal = DurableModelRequest(store, record, owner="runtime-2", resumed=True)
    await journal.prepare([])
    with pytest.raises(RecoveryAborted, match="endpoint"):
        await journal.before_send(httpx2.Request("POST", "https://new-provider.invalid/v1/chat"), 2)
    saved = await store.get("chat-1")
    assert saved.state == "superseded"
    assert saved.attempts == 1
    assert saved.endpoint == "https://old-provider.invalid/v1/chat"


@pytest.mark.asyncio
async def test_before_send_persists_input_and_reservation_without_auth_secrets(tmp_path):
    store = RecoveryStore(tmp_path)
    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1")
    await journal.prepare([ModelRequest(parts=[UserPromptPart("hello")])])
    request = httpx2.Request(
        "POST",
        "https://user:secret@model.invalid/v1/chat?api_key=secret",
        headers={"Authorization": "Bearer secret"},
    )
    await journal.before_send(request, 1)
    record = await RecoveryStore(tmp_path).get("chat-1")
    assert record.attempts == 1
    assert record.state == "sending"
    assert record.endpoint == "https://model.invalid/v1/chat"
    assert record.payload["messages"][0]["parts"][0]["content"] == "hello"
    import sqlite3

    with sqlite3.connect(store.db_path) as db:
        assert "secret" not in "\n".join(db.iterdump())


@pytest.mark.asyncio
@pytest.mark.parametrize("sdk_error", [False, True])
async def test_connection_wait_preserves_budget_and_resumes_on_endpoint_recovery(tmp_path, sdk_error):
    store = RecoveryStore(tmp_path)
    probes = 0
    statuses = []

    async def probe(_):
        nonlocal probes
        probes += 1
        return probes >= 3

    async def sleep(_):
        record = await store.get("chat-1")
        assert record.attempts == 1
        assert record.state == "waiting_for_connection"

    async def emit(kind, payload):
        statuses.append(payload["status"])

    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1", probe=probe, sleep=sleep, emit=emit)
    await journal.prepare([ModelRequest(parts=[UserPromptPart("hello")])])
    request = httpx2.Request("POST", "https://model.invalid/v1/chat")
    await journal.before_send(request, 1)
    if sdk_error:
        from openai import APIConnectionError

        journal.transport_failed(ExceptionGroup("model failed", [APIConnectionError(request=request)]))
    else:
        journal.transport_failed(httpx2.ConnectError("VPN lost"))
    await journal.before_send(request, 2)
    assert (await store.get("chat-1")).attempts == 2
    assert statuses == ["waiting_for_connection", "llm_retrying"]
    assert probes == 3


@pytest.mark.asyncio
async def test_user_stop_during_network_wait_prevents_next_send(tmp_path):
    store = RecoveryStore(tmp_path)

    async def probe(_):
        return False

    async def sleep(_):
        record = await store.get("chat-1")
        await store.update(record.chat_id, record.request_id, state="cancelled")

    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1", probe=probe, sleep=sleep)
    await journal.prepare([])
    request = httpx2.Request("POST", "https://model.invalid/v1/chat")
    await journal.before_send(request, 1)
    journal.transport_failed(httpx2.ReadTimeout("lost stream"))
    with pytest.raises(RecoveryAborted):
        await journal.before_send(request, 2)
    assert (await store.get("chat-1")).attempts == 1


@pytest.mark.asyncio
async def test_model_completion_boundary_prevents_tool_replay_after_restart(tmp_path):
    store = RecoveryStore(tmp_path)
    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1")
    await journal.prepare([])
    await journal.model_completed()
    await store.reconcile_startup()
    assert await store.pending() == []


@pytest.mark.asyncio
async def test_resumed_request_retains_attempt_count_and_completed_tool_messages(tmp_path):
    store = RecoveryStore(tmp_path)
    record = checkpoint().model_copy(update={"attempts": 4, "claimed_by": "runtime-2"})
    await store.create(record)
    journal = DurableModelRequest(store, record, owner="runtime-2", resumed=True)
    await journal.prepare([ModelRequest(parts=[UserPromptPart("hello")])])
    await journal.before_send(httpx2.Request("POST", "https://model.invalid/v1/chat"), 5)
    assert (await store.get("chat-1")).attempts == 5
    with pytest.raises(RecoveryAborted):
        await journal.before_send(httpx2.Request("POST", "https://model.invalid/v1/chat"), 6)


@pytest.mark.asyncio
async def test_real_agent_publishes_checkpoint_before_http_and_blocks_tool_replay(tmp_path):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.llm.retry_transport import make_llm_http_client
    from psh_sdk.client.event_translator import StreamEventTranslator
    from pydantic_ai import Agent
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    store = RecoveryStore(tmp_path)
    calls = 0
    tool_runs = []
    journals = []

    def journal_factory():
        seed = checkpoint().model_copy(update={"request_id": f"request-{len(journals) + 1}"})
        journal = DurableModelRequest(store, seed, owner="runtime-1")
        journals.append(journal)
        return journal

    async def http_handler(request):
        nonlocal calls
        calls += 1
        record = await RecoveryStore(tmp_path).get("chat-1")
        assert record.state == "sending"
        assert record.attempts == 1
        assert record.payload["messages"]
        if calls == 2:
            assert "file saved" in repr(record.payload["messages"])
        return httpx2.Response(200)

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(http_handler)) as client:

        async def model(messages, info):
            await client.post("https://model.invalid/v1/chat")
            if calls == 1:
                yield {0: DeltaToolCall(name="write_file", json_args="{}", tool_call_id="write-1")}
            else:
                yield "Finished"

        agent = Agent(FunctionModel(stream_function=model))

        @agent.tool_plain
        async def write_file() -> str:
            assert (await store.get("chat-1")).state == "model_completed"
            tool_runs.append("write")
            return "file saved"

        events = [
            e
            async for e in StreamEventTranslator("test").stream(
                stream_events(
                    agent,
                    "write a file",
                    capabilities=[ModelRequestRecovery(journal_factory=journal_factory)],
                )
            )
        ]
    assert not [e for e in events if e["type"] == "error"]
    assert tool_runs == ["write"]
    assert calls == 2
    assert len(journals) == 2


@pytest.mark.asyncio
async def test_restart_reconstructs_completed_response_prefix_without_partial_output():
    from psh_sdk.client.event_translator import StreamEventTranslator
    from pydantic_ai.messages import (
        ModelResponse,
        TextPart,
        ThinkingPart,
        ToolCallPart,
        ToolReturnPart,
    )

    messages = [
        ModelRequest(parts=[UserPromptPart("write a file")]),
        ModelResponse(
            parts=[
                ThinkingPart("plan"),
                TextPart("before tool"),
                ToolCallPart("write_file", {"path": "result.txt"}, "tool-1"),
            ]
        ),
        ModelRequest(parts=[ToolReturnPart("write_file", {"saved": True}, "tool-1")]),
    ]
    translator = StreamEventTranslator("test")
    reset = await translator.restore_completed_messages(messages)
    assert reset["type"] == "model_request_reset"
    assert reset["content"] == "before tool"
    assert any(p.get("type") == "tool_result" and p.get("id") == "tool-1" for p in reset["content_parts"])
    content, parts = translator.build_committed_parts()
    assert content == "before tool"
    assert "result.txt" in repr(parts)
    assert "saved" in repr(parts)


@pytest.mark.asyncio
async def test_configuration_change_while_waiting_prevents_retry(tmp_path):
    store = RecoveryStore(tmp_path)
    valid = True

    async def validate(record):
        return valid

    async def probe(_):
        return False

    async def sleep(_):
        nonlocal valid
        valid = False

    journal = DurableModelRequest(store, checkpoint(), owner="runtime-1", probe=probe, sleep=sleep, validate=validate)
    await journal.prepare([])
    request = httpx2.Request("POST", "https://model.invalid/v1/chat")
    await journal.before_send(request, 1)
    journal.transport_failed(httpx2.ConnectError("offline"))
    with pytest.raises(RecoveryAborted):
        await journal.before_send(request, 2)
    record = await store.get("chat-1")
    assert record.attempts == 1
    assert record.state == "superseded"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,headers,expected_sends,expected_state",
    [
        (503, {}, 5, "switching_model"),
        # A rate limit never switches models; without a waiter it retries in place.
        (429, {}, 5, "failed"),
        (401, {}, 1, "failed"),
        (429, {"x-psh-error-type": "budget_exceeded"}, 1, "failed"),
    ],
)
@pytest.mark.parametrize("allow_fallback", [True, False])
async def test_openai_wrapped_http_exhaustion_plans_fallback(
    tmp_path,
    status,
    headers,
    expected_sends,
    expected_state,
    allow_fallback,
):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.llm.retry_transport import make_llm_http_client
    from psh_sdk.client.event_translator import StreamEventTranslator
    from pydantic_ai import Agent
    from pydantic_ai.models.openai import OpenAIChatModel
    from pydantic_ai.providers.openai import OpenAIProvider

    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["psh-work"])
    sends = []

    async def no_sleep(_):
        pass

    async def respond(request):
        sends.append(request)
        return httpx2.Response(
            status,
            headers=headers,
            json={"error": {"message": "unavailable", "type": headers.get("x-psh-error-type", "server_error")}},
        )

    recovery = ModelRequestRecovery(
        allow_fallback=allow_fallback,
        journal_factory=lambda: DurableModelRequest(
            store,
            checkpoint().model_copy(update={"llm_id": "psh-coding"}),
            owner="runtime",
        ),
        sleep=no_sleep,
    )
    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(respond), sleep=no_sleep) as client:
        from openai import AsyncOpenAI

        sdk = AsyncOpenAI(base_url="http://mock.invalid/v1", api_key="synthetic", http_client=client, max_retries=0)
        agent = Agent(OpenAIChatModel("psh-coding", provider=OpenAIProvider(openai_client=sdk)))
        events = [
            e
            async for e in StreamEventTranslator("test").stream(stream_events(agent, "hello", capabilities=[recovery]))
        ]
    assert len(sends) == expected_sends
    assert (await store.get("chat-1")).state == (expected_state if allow_fallback else "failed")
    assert any(e["type"] == "error" for e in events)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,kind,switch",
    [
        (400, "invalid_request_error", True),
        (401, "authentication_error", False),
        (429, "budget_exceeded", False),
        (400, "context_length_exceeded", False),
        (400, "guardrail_blocked", False),
    ],
)
async def test_model_rejection_switches_without_exhausting_transport_budget(tmp_path, status, kind, switch):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.llm.retry_transport import make_llm_http_client
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.function import FunctionModel

    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["psh-work"])
    calls = []

    async def no_sleep(_):
        pass

    async def transport(request):
        calls.append(request)
        return httpx2.Response(status, headers={"x-psh-error-type": kind}, json={"error": {"type": kind}})

    def journal():
        return DurableModelRequest(store, checkpoint().model_copy(update={"llm_id": "psh-coding"}), owner="runtime")

    recovery = ModelRequestRecovery(journal_factory=journal, sleep=no_sleep)
    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(transport), sleep=no_sleep) as client:

        async def model(messages, info):
            response = await client.post("https://model.invalid/v1/chat")
            raise ModelHTTPError(response.status_code, "psh-coding", response.json())
            yield ""

        with pytest.raises(ModelHTTPError):
            await Agent(FunctionModel(stream_function=model), capabilities=[recovery]).run("hello")
    assert len(calls) == 1
    saved = await store.get("chat-1")
    assert (saved.state == "switching_model") is switch
    if switch:
        assert saved.payload["fallback_reason"] == "model_rejected"
        assert saved.attempts == 0


@pytest.mark.parametrize(
    "message,reason",
    [
        ("Range of input length should be [1, 983616]", None),
        ("Download multimodal file timed out", "model_rejected"),
    ],
)
def test_sse_overflow_body_is_left_to_compaction(message, reason):
    from local_runtime.chat.request_recovery import model_fallback_reason
    from pydantic_ai.exceptions import ModelHTTPError

    # The openai SDK keeps an SSE-framed error body as text.
    body = "data: " + json.dumps(
        {
            "error": {
                "code": "invalid_parameter_error",
                "param": None,
                "message": message,
                "type": "invalid_request_error",
            },
            "id": "chatcmpl-1",
        }
    )
    assert model_fallback_reason(ModelHTTPError(400, "provider-model", body)) == reason


def test_sdk_wrapped_status_error_does_not_wait_for_network(tmp_path):
    from openai import APIConnectionError

    journal = DurableModelRequest(RecoveryStore(tmp_path), checkpoint(), owner="runtime")
    request = httpx2.Request("POST", "https://provider.test")
    error = APIConnectionError(request=request)
    error.__cause__ = httpx2.HTTPStatusError(
        "rate limited", request=request, response=httpx2.Response(429, request=request)
    )
    journal.transport_failed(error)
    assert not journal.connection_wait.needs_probe


@pytest.mark.asyncio
async def test_checkpoint_history_is_saved_without_the_system_prompt(tmp_path):
    prompt = "You are psh. " * 5000
    history = [ModelRequest(parts=[UserPromptPart(content="hi")], instructions=prompt)]
    store = RecoveryStore(tmp_path)
    journal = DurableModelRequest(store, checkpoint(), owner="runtime")

    await journal.prepare(history, model_identity={"provider": "gateway", "model": "m"})

    saved = await store.get("chat-1")
    assert saved.payload["messages"][0]["instructions"] is None
    assert saved.payload["messages"][0]["parts"][0]["content"] == "hi"
    assert prompt not in json.dumps(saved.payload)
    assert history[0].instructions == prompt
