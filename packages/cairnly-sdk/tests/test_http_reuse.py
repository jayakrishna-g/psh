"""A stream read up to [DONE] is finished so its connection can be pooled; anything else closes as before."""

import asyncio
import importlib
import time

import pytest

from cairnly_sdk.http_reuse import DRAIN_TIMEOUT_SECONDS, drain_on_close

MODULES = ["httpx", "httpx2"]


def fake_stream(httpx_module, chunks, *, hang_after=None):
    class Stream(httpx_module.AsyncByteStream):
        def __init__(self):
            self.read = 0
            self.closed = False

        async def __aiter__(self):
            for index, chunk in enumerate(chunks):
                if hang_after is not None and index == hang_after:
                    await asyncio.sleep(3600)
                self.read += 1
                yield chunk

        async def aclose(self):
            self.closed = True

    return Stream()


def transport_for(httpx_module, inner, content_type="text/event-stream"):
    class Base(httpx_module.AsyncBaseTransport):
        async def handle_async_request(self, request):
            return httpx_module.Response(200, headers={"content-type": content_type}, stream=inner)

    return drain_on_close(Base(), httpx_module)


CHUNKS = [b'data: {"choices":[]}\n\n', b"data: [DONE]\n\n", b"", b""]  # chunked-body terminator after [DONE]


async def read_until_done(httpx_module, transport):
    async with httpx_module.AsyncClient(transport=transport) as client:
        async with client.stream("POST", "http://gateway.test/v1/chat/completions") as response:
            async for chunk in response.aiter_raw():
                if chunk.rstrip().endswith(b"[DONE]"):
                    break  # what the OpenAI SDK does


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_reader_stopping_at_done_finishes_the_body(name):
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, CHUNKS)
    await read_until_done(httpx_module, transport_for(httpx_module, inner))
    assert inner.read == len(CHUNKS)
    assert inner.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_reader_stopping_early_closes_without_reading_on(name):
    """A Stop or an error mid-stream must not wait for the rest of the answer."""
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, [b'data: {"a":1}\n\n', b'data: {"a":2}\n\n', b"data: [DONE]\n\n"])
    async with httpx_module.AsyncClient(transport=transport_for(httpx_module, inner)) as client:
        async with client.stream("POST", "http://gateway.test/v1/chat/completions") as response:
            async for _ in response.aiter_raw():
                break
    assert inner.read == 1
    assert inner.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_non_event_stream_responses_are_untouched(name):
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, [b"{}"])
    transport = transport_for(httpx_module, inner, content_type="application/json")
    response = await transport.handle_async_request(httpx_module.Request("GET", "http://gateway.test/"))
    assert response.stream is inner


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_draining_is_bounded_by_size(name):
    httpx_module = importlib.import_module(name)
    big = [b"data: [DONE]\n\n"] + [b"x" * 16384] * 20
    inner = fake_stream(httpx_module, [b'data: {"a":1}\n\n', *big])
    await read_until_done(httpx_module, transport_for(httpx_module, inner))
    assert inner.read < len(big) + 1  # stopped after ~64 KiB, not the whole tail
    assert inner.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_draining_is_bounded_by_time(name):
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, CHUNKS, hang_after=2)
    started = time.monotonic()
    await read_until_done(httpx_module, transport_for(httpx_module, inner))
    assert time.monotonic() - started < DRAIN_TIMEOUT_SECONDS + 0.5
    assert inner.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_cancellation_during_a_drain_still_closes_the_stream(name):
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, CHUNKS, hang_after=2)
    task = asyncio.create_task(read_until_done(httpx_module, transport_for(httpx_module, inner)))
    await asyncio.sleep(0.1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert inner.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("name", MODULES)
async def test_fully_read_streams_close_normally(name):
    httpx_module = importlib.import_module(name)
    inner = fake_stream(httpx_module, CHUNKS)
    async with httpx_module.AsyncClient(transport=transport_for(httpx_module, inner)) as client:
        async with client.stream("POST", "http://gateway.test/v1/chat/completions") as response:
            await response.aread()
    assert inner.read == len(CHUNKS)
    assert inner.closed
