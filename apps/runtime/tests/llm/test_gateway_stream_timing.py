"""gateway_stream_timing: one line per gateway completion, offsets from send."""

import asyncio

import httpx2
import pytest
from structlog.testing import capture_logs

ENDPOINT = "https://gateway.test/llm/v1/chat/completions"
FIRST_DATA_DELAY = 0.2
BODY_PARTS = [
    b": heartbeat\n\n",
    b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
    b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    b"data: [DONE]\n\n",
]


class _SlowGatewayStream(httpx2.AsyncByteStream):
    """A heartbeat at once, then the first data line split across two reads."""

    async def __aiter__(self):
        yield BODY_PARTS[0]
        await asyncio.sleep(FIRST_DATA_DELAY)
        yield BODY_PARTS[1][:3]
        yield BODY_PARTS[1][3:]
        yield BODY_PARTS[2]
        yield BODY_PARTS[3]


async def no_sleep(_):
    pass


def gateway_client(handler):
    from local_runtime.gateway.llm import make_gateway_http_client

    return make_gateway_http_client(
        gateway_url="https://gateway.test",
        wrapped_transport=httpx2.MockTransport(handler),
        sleep=no_sleep,
    )


def handler(request):
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        stream=_SlowGatewayStream(),
        request=request,
    )


def timing_lines(logs):
    return [entry for entry in logs if entry["event"] == "gateway_stream_timing"]


@pytest.mark.asyncio
async def test_slow_first_data_line_is_timed_past_heartbeats():
    with capture_logs() as logs:
        async with gateway_client(handler) as client:
            async with client.stream(
                "POST",
                ENDPOINT,
                json={"model": "cairnly-coding", "stream": True},
                headers={"X-Request-Id": "turn-1", "X-Cairnly-Request-Id": "turn-1"},
            ) as response:
                body = b"".join([chunk async for chunk in response.aiter_raw()])

    assert body == b"".join(BODY_PARTS)
    (entry,) = timing_lines(logs)
    assert entry["request_id"] == "turn-1"
    assert entry["status_code"] == 200
    assert entry["completed"] is True
    assert entry["error"] is None
    assert entry["bytes"] == len(body)
    assert 0 <= entry["headers_ms"] <= entry["first_byte_ms"]
    # The heartbeat arrived at once; the first data line only after the pause.
    assert entry["first_byte_ms"] < FIRST_DATA_DELAY * 1000 / 2
    assert entry["first_data_ms"] >= entry["first_byte_ms"] + FIRST_DATA_DELAY * 1000 - 20
    assert entry["first_data_ms"] <= entry["last_byte_ms"]
    assert entry["max_gap_ms"] >= FIRST_DATA_DELAY * 1000 - 20


@pytest.mark.asyncio
async def test_early_close_logs_once_and_other_requests_are_not_timed():
    def any_handler(request):
        if request.url.path.endswith("/chat/completions"):
            return handler(request)
        return httpx2.Response(200, json={"data": []}, request=request)

    with capture_logs() as logs:
        async with gateway_client(any_handler) as client:
            await client.get("https://gateway.test/llm/v1/models")
            async with client.stream("POST", ENDPOINT, json={"stream": True}) as response:
                async for _chunk in response.aiter_raw():
                    break  # the reader stops early, as on Stop

    (entry,) = timing_lines(logs)
    assert entry["request_id"] is None
    assert entry["completed"] is False
    assert entry["first_byte_ms"] is not None
