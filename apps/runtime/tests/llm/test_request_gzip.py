"""Gateway compression must preserve bytes, routing and the existing send budget."""

import asyncio
import gzip
import json
import random

import httpx2
import pytest
from local_runtime.llm.retry_transport import (
    LLM_HTTP_TIMEOUT,
    LlmRequestAttemptBudget,
    bind_llm_attempt_budget,
    make_llm_http_client,
)

ENDPOINT = "https://gateway.test/llm/v1/chat/completions"
BODY = json.dumps(
    {"model": "cairnly-coding", "messages": [{"role": "user", "content": "你好 code\n" * 20000}]}
).encode()
CAPABILITY = {
    "cairnly_capabilities": {
        "request_gzip": {
            "max_encoded_bytes": 16 * 1024 * 1024,
            "max_decoded_bytes": 64 * 1024 * 1024,
        }
    }
}


def policy():
    from local_runtime.gateway.request_gzip import GatewayGzipPolicy

    result = GatewayGzipPolicy()
    result.update(CAPABILITY, ttl_seconds=300)
    return result


async def no_sleep(_):
    pass


def gateway_client(support, handler):
    from local_runtime.gateway.llm import make_gateway_http_client

    return make_gateway_http_client(
        gateway_url="https://gateway.test",
        compression=support,
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=no_sleep,
    )


@pytest.mark.asyncio
async def test_compression_preserves_bytes_headers_and_five_send_budget():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx2.Response(503, request=request)

    budget = LlmRequestAttemptBudget()
    with bind_llm_attempt_budget(budget):
        async with gateway_client(policy(), handler) as client:
            with pytest.raises(httpx2.HTTPStatusError):
                await client.post(
                    ENDPOINT,
                    content=BODY,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": "Bearer synthetic",
                        "x-request-id": "same-request",
                    },
                )
    assert len(requests) == budget.attempts == 5
    for request in requests:
        assert request.headers["content-encoding"] == "gzip"
        assert gzip.decompress(request.content) == BODY
        assert int(request.headers["content-length"]) == len(request.content)
        assert "transfer-encoding" not in request.headers
        assert request.headers["authorization"] == "Bearer synthetic"
        assert request.headers["x-request-id"] == "same-request"
    assert all(request.content is requests[0].content for request in requests)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url,method,body,headers",
    [
        (
            "https://other.test/llm/v1/chat/completions",
            "POST",
            BODY,
            {"Content-Type": "application/json"},
        ),
        ("https://gateway.test/llm/v1/models", "POST", BODY, {"Content-Type": "application/json"}),
        (ENDPOINT, "GET", BODY, {"Content-Type": "application/json"}),
        (ENDPOINT, "POST", b'{"small":true}', {"Content-Type": "application/json"}),
        (ENDPOINT, "POST", BODY, {"Content-Type": "multipart/form-data"}),
        (
            ENDPOINT,
            "POST",
            BODY,
            {"Content-Type": "application/json", "Content-Encoding": "identity"},
        ),
    ],
)
async def test_ineligible_requests_are_unchanged(url, method, body, headers):
    def handler(request):
        assert request.content == body
        assert request.headers.get("content-encoding") == headers.get("Content-Encoding")
        return httpx2.Response(200)

    async with gateway_client(policy(), handler) as client:
        assert (await client.request(method, url, content=body, headers=headers)).status_code == 200


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capability",
    [
        {},
        {"cairnly_capabilities": None},
        {"cairnly_capabilities": {"request_gzip": True}},
        {
            "cairnly_capabilities": {
                "request_gzip": {"max_encoded_bytes": True, "max_decoded_bytes": 2000000}
            }
        },
    ],
)
async def test_missing_or_invalid_capability_keeps_plain_json(capability):
    support = policy()
    support.update(capability, ttl_seconds=300)

    def handler(request):
        assert "content-encoding" not in request.headers
        assert request.content == BODY
        return httpx2.Response(200)

    async with gateway_client(support, handler) as client:
        await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})


@pytest.mark.asyncio
async def test_expired_capability_disables_compression(monkeypatch):
    import local_runtime.gateway.request_gzip as module

    monkeypatch.setattr(module.time, "monotonic", lambda: 0)
    support = policy()
    monkeypatch.setattr(module.time, "monotonic", lambda: 301)

    def handler(request):
        assert request.content == BODY
        assert "content-encoding" not in request.headers
        return httpx2.Response(200)

    async with gateway_client(support, handler) as client:
        await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})


@pytest.mark.asyncio
async def test_user_switch_sends_plain_json_and_resumes_without_relearning():
    support = policy()
    encodings = []

    def handler(request):
        encodings.append(request.headers.get("content-encoding"))
        # The gateway keeps advertising support while the user's switch is off.
        return httpx2.Response(200, headers={
            "X-Cairnly-Request-Gzip": "max_encoded_bytes=16777216; max_decoded_bytes=67108864",
        })

    async with gateway_client(support, handler) as client:
        for enabled in (False, True):
            support.enabled = enabled
            await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
    assert encodings == [None, "gzip"]


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", ["max_encoded_bytes", "max_decoded_bytes"])
async def test_exceeding_advertised_limits_uses_plain_json(limit):
    support = policy()
    limits = {"max_encoded_bytes": 16000000, "max_decoded_bytes": 64000000, limit: 100}
    support.update({"cairnly_capabilities": {"request_gzip": limits}}, ttl_seconds=300)

    def handler(request):
        assert request.content == BODY
        assert "content-encoding" not in request.headers
        return httpx2.Response(200)

    async with gateway_client(support, handler) as client:
        await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})


@pytest.mark.asyncio
async def test_non_gateway_client_remains_plain_even_for_gateway_named_model():
    def handler(request):
        assert request.content == BODY
        assert "content-encoding" not in request.headers
        return httpx2.Response(200)

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(handler)) as client:
        await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})


@pytest.mark.asyncio
async def test_ambiguous_400_does_not_resend_uncompressed():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx2.Response(400)

    async with gateway_client(policy(), handler) as client:
        response = await client.post(
            ENDPOINT, content=BODY, headers={"Content-Type": "application/json"}
        )
    assert response.status_code == 400
    assert len(requests) == 1
    assert requests[0].headers["content-encoding"] == "gzip"


@pytest.mark.asyncio
async def test_poor_compression_keeps_original_bytes():
    # High-entropy input must not be expanded. The transport doesn't parse JSON.
    body = random.Random(7).randbytes(100000)

    def handler(request):
        assert request.content == body
        assert "content-encoding" not in request.headers
        return httpx2.Response(200)

    async with gateway_client(policy(), handler) as client:
        await client.post(ENDPOINT, content=body, headers={"Content-Type": "application/json"})


@pytest.mark.asyncio
async def test_stop_during_offloaded_compression_never_sends(monkeypatch):
    import threading

    import local_runtime.gateway.request_gzip as module

    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()
    original = gzip.compress

    def slow_compress(*args, **kwargs):
        started.set()
        release.wait(5)
        try:
            return original(*args, **kwargs)
        finally:
            finished.set()

    monkeypatch.setattr(module.gzip, "compress", slow_compress)
    calls = []

    def handler(request):
        calls.append(request)
        return httpx2.Response(200)

    async with gateway_client(policy(), handler) as client:
        task = asyncio.create_task(
            client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
        )
        try:
            assert await asyncio.to_thread(started.wait, 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert calls == []
        finally:
            release.set()
            await asyncio.to_thread(finished.wait, 2)


@pytest.mark.asyncio
async def test_chat_responses_renew_capability_without_catalog_polling(monkeypatch):
    from types import SimpleNamespace

    import local_runtime.gateway.request_gzip as module

    clock = [0.0]
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    support = policy()
    encodings = []

    def handler(request):
        encodings.append(request.headers.get("content-encoding"))
        return httpx2.Response(
            200,
            headers={"X-Cairnly-Request-Gzip": "max_encoded_bytes=8388608; max_decoded_bytes=16777216"},
        )

    async with gateway_client(support, handler) as client:
        for minute in (0, 4, 8, 12, 16, 20):
            clock[0] = minute * 60
            await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
    assert encodings == ["gzip"] * 6


@pytest.mark.asyncio
async def test_cold_client_learns_support_from_completion_response():
    from local_runtime.gateway.request_gzip import GatewayGzipPolicy

    encodings = []

    def handler(request):
        encodings.append(request.headers.get("content-encoding"))
        return httpx2.Response(
            200,
            headers={"X-Cairnly-Request-Gzip": "max_encoded_bytes=8388608; max_decoded_bytes=16777216"},
        )

    async with gateway_client(GatewayGzipPolicy(), handler) as client:
        for _ in range(2):
            await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
    assert encodings == [None, "gzip"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "value",
    [
        None,
        "disabled",
        "max_encoded_bytes=-1; max_decoded_bytes=100",
        "max_encoded_bytes=4; max_encoded_bytes=8; max_decoded_bytes=100",
    ],
)
async def test_missing_disabled_or_invalid_response_capability_returns_to_json(value):
    encodings = []

    def handler(request):
        encodings.append(request.headers.get("content-encoding"))
        return httpx2.Response(200, headers={"X-Cairnly-Request-Gzip": value} if value else {})

    async with gateway_client(policy(), handler) as client:
        for _ in range(2):
            await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
    assert encodings == ["gzip", None]


@pytest.mark.asyncio
async def test_gateway_write_budget_covers_large_plain_upload_without_mutating_client():
    from local_runtime.gateway.request_gzip import GatewayGzipPolicy

    observed = []

    def handler(request):
        observed.append(request.extensions["timeout"].copy())
        return httpx2.Response(200)

    async with gateway_client(GatewayGzipPolicy(), handler) as client:
        request = client.build_request(
            "POST",
            ENDPOINT,
            content=b"x" * (1024 * 1024),
            headers={"Content-Type": "application/json"},
        )
        await client.send(request)
        # The caller's request and the client keep the client's own budget.
        assert request.extensions["timeout"]["write"] == LLM_HTTP_TIMEOUT.write
        assert client.timeout.write == LLM_HTTP_TIMEOUT.write
    assert observed == [{"connect": 10, "read": 300, "write": 94, "pool": 30}]


@pytest.mark.asyncio
async def test_gateway_write_budget_uses_compressed_bytes_and_is_bounded():
    observed = []

    def handler(request):
        observed.append((len(request.content), request.extensions["timeout"].copy()))
        return httpx2.Response(200, headers={"X-Cairnly-Request-Gzip": "disabled"})

    async with gateway_client(policy(), handler) as client:
        await client.post(ENDPOINT, content=BODY, headers={"Content-Type": "application/json"})
        await client.post(
            ENDPOINT,
            content=b"x" * (16 * 1024 * 1024),
            headers={"Content-Type": "application/json"},
        )
    assert observed[0][0] < len(BODY)
    assert 30 < observed[0][1]["write"] < 40
    assert observed[1][1]["write"] == 300
    assert observed[0][1]["read"] == observed[1][1]["read"] == 300


@pytest.mark.asyncio
async def test_custom_provider_large_upload_keeps_existing_write_budget():
    def handler(request):
        assert request.extensions["timeout"]["write"] == LLM_HTTP_TIMEOUT.write
        return httpx2.Response(200)

    async with make_llm_http_client(wrapped_transport=httpx2.MockTransport(handler)) as client:
        await client.post(
            "https://custom.test/v1/chat/completions",
            content=b"x" * (1024 * 1024),
            headers={"Content-Type": "application/json"},
        )
