"""The process-wide transport: one place for trust, proxies, and pool recovery.

These pin the interceptor contract that every outbound client relies on
implicitly, so a call site can no longer opt out of policy by accident.
"""

from __future__ import annotations

import asyncio
import ssl

import httpx2
import pytest
from local_runtime.network import http as http_module
from local_runtime.network import tls as tls_module
from local_runtime.network.egress import (
    EgressRecycler,
    clear_egress_resets,
    registered_egress_resets,
    reset_egress,
)
from local_runtime.network.http import (
    RuntimeTransport,
    log_proxy_environment,
    make_http_client,
    runtime_transport,
    shutdown_runtime_transport,
)


@pytest.fixture(autouse=True)
async def _fresh_process_state() -> None:
    """The transport and the hook registry are process-wide; isolate each test."""

    clear_egress_resets()
    await shutdown_runtime_transport()
    tls_module.reset_ssl_context()
    yield
    await shutdown_runtime_transport()
    clear_egress_resets()
    tls_module.reset_ssl_context()


class _Handler:
    """A scripted inner pool: each request pops the next outcome."""

    def __init__(self, *outcomes: object) -> None:
        self.outcomes = list(outcomes)
        self.requests: list[httpx2.Request] = []

    async def __call__(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        outcome = self.outcomes.pop(0) if self.outcomes else httpx2.Response(200)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


def _transport_over(handler: _Handler, **recycler: float) -> tuple[RuntimeTransport, list[int]]:
    """A RuntimeTransport whose pools are MockTransport clients; counts builds."""

    builds: list[int] = []

    def build_pool() -> httpx2.AsyncClient:
        builds.append(len(builds) + 1)
        return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))

    kwargs = {"failure_threshold": 2, "cooldown_seconds": 0.0}
    kwargs.update(recycler)
    transport = RuntimeTransport(
        build_pool=build_pool,
        recycler=EgressRecycler(**kwargs),
    )
    return transport, builds


# ── Wiring every client shares ──────────────────────────────────────────────


async def test_the_pool_verifies_with_the_process_trust_context() -> None:
    transport = runtime_transport()
    pool = transport.pool_client._transport._pool
    assert pool._ssl_context is tls_module.ssl_context()
    assert pool._ssl_context.verify_mode is ssl.CERT_REQUIRED
    assert pool._ssl_context.check_hostname is True


async def test_every_client_shares_the_one_transport() -> None:
    first = make_http_client(timeout=1.0)
    second = make_http_client(timeout=httpx2.Timeout(2.0, read=5.0))
    try:
        assert first._transport is runtime_transport()
        assert second._transport is runtime_transport()
    finally:
        await first.aclose()
        await second.aclose()


async def test_closing_a_client_does_not_close_the_shared_pool() -> None:
    handler = _Handler(httpx2.Response(200), httpx2.Response(200))
    transport, builds = _transport_over(handler)

    async with httpx2.AsyncClient(transport=transport, timeout=1.0) as client:
        await client.get("https://a.test/")
    # The `async with` closed the client, which closes its transport — ours is
    # deliberately a no-op. The next client rides the same, still-open pool.
    async with httpx2.AsyncClient(transport=transport, timeout=1.0) as client:
        response = await client.get("https://a.test/")

    assert response.status_code == 200
    assert builds == [1]


def test_call_sites_cannot_opt_out_of_policy() -> None:
    for forbidden in ("verify", "transport", "trust_env", "proxy", "mounts"):
        with pytest.raises(TypeError, match=forbidden):
            make_http_client(timeout=1.0, **{forbidden: object()})


async def test_the_transport_joins_the_egress_reset_registry_once() -> None:
    runtime_transport()
    runtime_transport()
    assert registered_egress_resets().count("runtime_transport") == 1

    await shutdown_runtime_transport()
    assert "runtime_transport" not in registered_egress_resets()


# ── Proxies ─────────────────────────────────────────────────────────────────


def test_httpx_still_exposes_the_per_url_router() -> None:
    # The one private httpx call the transport depends on. httpx drops env
    # proxy support whenever a client is given an explicit transport, so the
    # pool holder has to route per URL itself — through this method.
    assert callable(getattr(httpx2.AsyncClient, "_transport_for_url", None))


async def test_env_proxies_are_honoured_through_the_transport(monkeypatch) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.corp.test:3128")
    monkeypatch.setenv("NO_PROXY", "internal.test")

    transport = runtime_transport()
    proxied = transport._current().route(httpx2.URL("https://gateway.test/health"))
    direct = transport._current().route(httpx2.URL("https://internal.test/health"))

    # httpx builds a distinct transport per proxy; the direct route is the
    # client's own pool. Both must be reachable from one RuntimeTransport.
    assert proxied is not direct
    assert direct is transport.pool_client._transport
    assert proxied._pool.__class__.__name__ == "AsyncHTTPProxy"


def test_proxy_environment_is_logged_by_name_only() -> None:
    configured = log_proxy_environment(
        {"HTTPS_PROXY": "http://user:secret@proxy.test:8080", "NO_PROXY": "", "HTTP_PROXY": " "}
    )
    assert configured == ("HTTPS_PROXY",)


# ── Reactive recovery ───────────────────────────────────────────────────────


async def test_consecutive_connect_failures_drop_the_pool() -> None:
    handler = _Handler(
        httpx2.ConnectError("refused"),
        httpx2.ConnectError("refused"),
        httpx2.Response(200),
    )
    transport, builds = _transport_over(handler, failure_threshold=2)
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)

    with pytest.raises(httpx2.ConnectError):
        await client.get("https://a.test/")
    assert builds == [1]  # one failure is not evidence
    with pytest.raises(httpx2.ConnectError):
        await client.get("https://a.test/")
    assert transport.generation == 1  # retired, but nothing rebuilt yet

    response = await client.get("https://a.test/")
    assert response.status_code == 200
    assert builds == [1, 2]  # the next request opened fresh sockets


async def test_a_success_in_between_disproves_a_stale_pool() -> None:
    # Healthy traffic to unrelated hosts keeps zeroing the count: one flaky
    # peer must not cost every other client its connections.
    handler = _Handler(
        httpx2.ConnectError("refused"),
        httpx2.Response(200),
        httpx2.ConnectError("refused"),
        httpx2.Response(200),
    )
    transport, builds = _transport_over(handler, failure_threshold=2)
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)

    for _ in range(2):
        with pytest.raises(httpx2.ConnectError):
            await client.get("https://flaky.test/")
        await client.get("https://healthy.test/")

    assert builds == [1]


@pytest.mark.parametrize(
    "exc",
    [
        httpx2.ConnectTimeout("no answer"),
        httpx2.ReadTimeout("slow peer"),
        httpx2.ConnectError("certificate verify failed: unable to get local issuer"),
    ],
    ids=["connect-timeout", "read-timeout", "tls"],
)
async def test_faults_a_rebuild_cannot_fix_do_not_reset(exc: Exception) -> None:
    handler = _Handler(exc, exc, exc, httpx2.Response(200))
    transport, builds = _transport_over(handler, failure_threshold=1)
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)

    for _ in range(3):
        with pytest.raises(type(exc)):
            await client.get("https://a.test/")
    await client.get("https://a.test/")

    assert builds == [1]


async def test_a_reset_never_cuts_a_response_still_streaming() -> None:
    # The LLM path holds an SSE stream open for a whole turn. A reset from the
    # connectivity loop must let that finish on its socket; only new requests
    # move to the fresh pool.
    closed: list[int] = []

    class ClosableClient(httpx2.AsyncClient):
        async def aclose(self) -> None:
            closed.append(id(self))
            await super().aclose()

    async def slow_body():
        yield b"part-1"
        yield b"part-2"

    handler = _Handler(
        httpx2.Response(200, stream=httpx2.ByteStream(b"")),  # replaced below
    )

    async def streaming_handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, stream=_AsyncIterStream(slow_body()))

    builds: list[int] = []

    def build_pool() -> httpx2.AsyncClient:
        builds.append(1)
        return ClosableClient(transport=httpx2.MockTransport(streaming_handler))

    transport = RuntimeTransport(build_pool=build_pool)
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)

    async with client.stream("GET", "https://llm.test/stream") as response:
        chunks = response.aiter_bytes()
        assert await anext(chunks) == b"part-1"

        await transport.reset(reason="test")
        assert closed == []  # retired, not closed: the stream is mid-flight

        assert await anext(chunks) == b"part-2"

    assert len(closed) == 1  # released on stream close → the old pool goes
    await client.get("https://llm.test/next")
    assert len(builds) == 2

    del handler


class _AsyncIterStream(httpx2.AsyncByteStream):
    def __init__(self, agen) -> None:
        self._agen = agen

    async def __aiter__(self):
        async for chunk in self._agen:
            yield chunk

    async def aclose(self) -> None:
        await self._agen.aclose()


async def test_body_failures_recycle_without_replaying_partial_responses():
    calls = []
    builds = []

    async def body():
        yield b"partial"
        raise httpx2.ReadError("connection reset")

    async def handle(request):
        calls.append(request)
        return httpx2.Response(200, stream=_AsyncIterStream(body()))

    def build():
        builds.append(1)
        return httpx2.AsyncClient(transport=httpx2.MockTransport(handle))

    transport = RuntimeTransport(
        build_pool=build, recycler=EgressRecycler(failure_threshold=2, cooldown_seconds=0)
    )
    try:
        async with httpx2.AsyncClient(transport=transport) as client:
            for _ in range(3):
                async with client.stream(
                    "POST", "https://llm.test/chat", content=b"one turn"
                ) as response:
                    chunks = response.aiter_bytes()
                    assert await anext(chunks) == b"partial"
                    with pytest.raises(httpx2.ReadError):
                        await anext(chunks)
        assert len(calls) == 3  # The transport never replays a mutation or partial stream.
        assert len(builds) == 2
    finally:
        await transport.shutdown()


@pytest.mark.parametrize("outcome", ["cancel", "timeout", "early-close"])
async def test_interrupted_body_releases_pool_without_false_recovery(outcome):
    started = asyncio.Event()
    recycler = EgressRecycler(failure_threshold=1, cooldown_seconds=0)

    async def body():
        started.set()
        yield b"partial"
        if outcome == "timeout":
            raise httpx2.ReadTimeout("slow peer")
        await asyncio.Event().wait()

    async def handle(request):
        return httpx2.Response(200, stream=_AsyncIterStream(body()))

    transport = RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handle)),
        recycler=recycler,
    )
    try:
        async with httpx2.AsyncClient(transport=transport) as client:
            if outcome == "cancel":
                task = asyncio.create_task(client.get("https://llm.test/stream"))
                await started.wait()
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                async with client.stream("GET", "https://llm.test/stream") as response:
                    chunks = response.aiter_bytes()
                    assert await anext(chunks) == b"partial"
                    if outcome == "timeout":
                        with pytest.raises(httpx2.ReadTimeout):
                            await anext(chunks)
            assert transport.generation == 1
            assert recycler.consecutive_failures == 0
            assert transport._current().in_flight == 0
    finally:
        await transport.shutdown()


async def test_the_connectivity_loop_reset_reaches_the_pool() -> None:
    handler = _Handler()
    builds: list[int] = []

    def build_pool() -> httpx2.AsyncClient:
        builds.append(1)
        return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))

    # Install a scripted transport as the process singleton, registered the
    # way runtime_transport() registers the real one.
    http_module._install_transport(RuntimeTransport(build_pool=build_pool))
    transport = runtime_transport()
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)
    await client.get("https://a.test/")
    assert len(builds) == 1

    assert await reset_egress("connectivity_probes_failing") == 1
    await client.get("https://a.test/")
    assert len(builds) == 2


async def test_a_reset_rebuilds_with_the_current_trust_context() -> None:
    # The connectivity loop resets the cached context first, then egress. The
    # rebuilt pool must read the *new* context, not the one it was born with.
    transport = runtime_transport()
    before = transport.pool_client._transport._pool._ssl_context
    assert before is tls_module.ssl_context()

    tls_module.reset_ssl_context()
    await transport.reset(reason="test")

    after = transport.pool_client._transport._pool._ssl_context
    assert after is tls_module.ssl_context()
    assert after is not before


async def test_transport_failures_are_named_in_the_log(monkeypatch) -> None:
    events: list[tuple[str, dict]] = []

    class _Logger:
        def warning(self, event: str, **kw: object) -> None:
            events.append((event, kw))

        def info(self, event: str, **kw: object) -> None:
            events.append((event, kw))

        def debug(self, event: str, **kw: object) -> None:
            events.append((event, kw))

    monkeypatch.setattr(http_module, "logger", _Logger())
    handler = _Handler(httpx2.ConnectError("refused", request=None))
    transport, _ = _transport_over(handler, failure_threshold=5)
    client = httpx2.AsyncClient(transport=transport, timeout=1.0)

    with pytest.raises(httpx2.ConnectError):
        await client.get("https://gateway.test/health")

    failures = [kw for event, kw in events if event == "egress_request_failed"]
    assert len(failures) == 1
    assert failures[0]["host"] == "gateway.test"
    assert failures[0]["reason"] == "connection_failed"
    assert failures[0]["error_type"] == "ConnectError"
