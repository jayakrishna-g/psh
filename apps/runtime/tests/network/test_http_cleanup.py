"""Cancellation must finish HTTP cleanup before a health-probe round returns."""

from __future__ import annotations

import asyncio
from collections import Counter

import anyio
import httpx2
import pytest
from httpcore2._async.http11 import AsyncHTTP11Connection
from local_runtime.gateway import health
from local_runtime.network.http import RuntimeTransport

from tests.network.test_llm_socket_cleanup import _client_socket_states, _tls_contexts
from tests.network.test_llm_socket_cleanup import gateway_socket as gateway_socket

__all__ = ["gateway_socket"]


class HealthPeer:
    def __init__(self):
        self.accepted = 0
        self.requests = Counter()
        self.writers = set()
        self.tasks = set()
        self.changed = asyncio.Event()
        self.port = 0

    async def serve(self, reader, writer):
        self.accepted += 1
        self.writers.add(writer)
        self.tasks.add(asyncio.current_task())
        try:
            while True:
                request = await reader.readuntil(b"\r\n\r\n")
                method = request.split(b" ", 1)[0].decode()
                self.requests[method] += 1
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n")
                if method != "HEAD":
                    writer.write(b"ok")
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass
            self.writers.discard(writer)
            self.tasks.discard(asyncio.current_task())
            self.changed.set()

    async def drained(self):
        async with asyncio.timeout(3):
            while self.tasks:
                self.changed.clear()
                await self.changed.wait()


@pytest.fixture(params=["tcp", "tls"])
async def health_socket(request, tmp_path):
    server_tls, client_tls = _tls_contexts(tmp_path) if request.param == "tls" else (None, True)
    peer = HealthPeer()
    pools = []

    def build_pool():
        client = httpx2.AsyncClient(verify=client_tls, trust_env=False)
        pools.append(client)
        return client

    transport = RuntimeTransport(build_pool=build_pool)
    client = httpx2.AsyncClient(transport=transport, timeout=3)
    server = await asyncio.start_server(peer.serve, "127.0.0.1", 0, ssl=server_tls)
    peer.port = server.sockets[0].getsockname()[1]
    url = f"{'https' if server_tls else 'http'}://127.0.0.1:{peer.port}/health"
    try:
        yield peer, transport, client, url, pools
    finally:
        await client.aclose()
        await transport.shutdown()
        # Also reclaim intentionally broken pre-fix connections on assertion failure.
        for pool in pools:
            await pool.aclose()
        server.close()
        for writer in tuple(peer.writers):
            writer.close()
        await asyncio.gather(*tuple(peer.tasks), return_exceptions=True)
        await server.wait_closed()


@pytest.fixture
def response_close_barrier(monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    original = AsyncHTTP11Connection._response_closed

    async def hold_close(connection):
        entered.set()
        await release.wait()
        await original(connection)

    # Delay only scheduling at the real close boundary; keep actual pool/socket cleanup.
    monkeypatch.setattr(AsyncHTTP11Connection, "_response_closed", hold_close)
    return entered, release


def _start_deadline_at_cleanup(monkeypatch, entered):
    wait = asyncio.wait

    async def wait_after_cleanup_starts(tasks, *, timeout):
        # Exercise cancellation during close, independently of connection/TLS
        # setup speed. The actual probe group still owns and expires its timer.
        await entered.wait()
        return await wait(tasks, timeout=timeout)

    monkeypatch.setattr(health.asyncio, "wait", wait_after_cleanup_starts)


async def _wait_for_cancellation(task):
    async with asyncio.timeout(3):
        while not task.cancelling():
            await asyncio.sleep(0)
    # Let the cancelled caller handle its cancellation before inspecting ownership.
    await asyncio.sleep(0)


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize("cancel", ["deadline", "round"])
@pytest.mark.parametrize("retired", [False, True], ids=["current-pool", "retired-pool"])
async def test_cancelled_health_probe_joins_response_cleanup(
    health_socket, response_close_barrier, monkeypatch, method, cancel, retired
):
    peer, transport, client, url, pools = health_socket
    entered, release = response_close_barrier
    _start_deadline_at_cleanup(monkeypatch, entered)
    probe_task = None

    async def probe():
        nonlocal probe_task
        probe_task = asyncio.current_task()
        return await health._request_probe(
            lambda: client.request(method, url), success=lambda status: status == 200
        )

    monkeypatch.setattr(health, "GATEWAY_REQUEST_TIMEOUT", 0.1 if cancel == "deadline" else 3)
    group = asyncio.create_task(health._run_probe_group({"gateway": probe}))
    try:
        await asyncio.wait_for(entered.wait(), 3)
        pool = transport._current()
        if retired:
            await transport.reset(reason="test_retired_probe")
        if cancel == "round":
            group.cancel()
        await _wait_for_cancellation(probe_task)
        assert pool.in_flight == 1, "The response still owns its connection during cleanup"
        assert not group.done(), "Probe cancellation must join cleanup before returning"
        assert not pool.client.is_closed

        release.set()
        if cancel == "round":
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(group, 3)
        else:
            results = await asyncio.wait_for(group, 3)
            assert results["gateway"].reachable is False
            assert results["gateway"].reason == "timeout"
        assert pool.in_flight == 0
        core_pool = pool.client._transport._pool
        assert not core_pool._requests, "HTTPcore must release the cancelled probe's request"
        if retired:
            assert pool.client.is_closed
            await peer.drained()
        else:
            assert len(core_pool.connections) == 1
            assert core_pool.connections[0].is_idle()

        response = await client.request(method, url)
        assert response.status_code == 200
        assert response.content == (b"ok" if method == "GET" else b"")
        assert peer.accepted == (2 if retired else 1), "Healthy connections should be reused"
        assert peer.requests[method] == 2, "Cancelled probes must not be retried"
        assert transport._recycler.consecutive_failures == 0
        await transport.shutdown()
        assert all(pool.is_closed for pool in pools)
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        release.set()
        if not group.done():
            group.cancel()
        await asyncio.gather(group, return_exceptions=True)


async def test_repeated_cancellation_and_concurrent_close_join_the_same_cleanup(
    health_socket, response_close_barrier
):
    peer, transport, client, url, _pools = health_socket
    entered, release = response_close_barrier
    response = await client.send(client.build_request("GET", url), stream=True)
    # Exercise the transport stream directly: HTTPX marks Response.is_closed before
    # awaiting stream cleanup, so another Response.aclose() intentionally skips it.
    stream = response.stream
    first = asyncio.create_task(stream.aclose())
    second = None
    try:
        await asyncio.wait_for(entered.wait(), 3)
        first.cancel("first stop")
        await _wait_for_cancellation(first)
        second = asyncio.create_task(stream.aclose())
        first.cancel("second stop")
        await asyncio.sleep(0)
        assert not first.done(), "Repeated cancellation must not abandon cleanup"
        assert not second.done(), "Concurrent close must join the original cleanup"
        assert transport._current().in_flight == 1
        release.set()
        with pytest.raises(asyncio.CancelledError, match="first stop"):
            await asyncio.wait_for(first, 3)
        await asyncio.wait_for(second, 3)
        await stream.aclose()
        assert transport._current().in_flight == 0
        assert not transport.pool_client._transport._pool._requests
        await transport.shutdown()
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        release.set()
        await asyncio.gather(*(task for task in (first, second) if task), return_exceptions=True)
        await response.aclose()


async def test_close_inside_cancelled_anyio_scope_finishes_before_scope_exits(
    health_socket, response_close_barrier
):
    peer, transport, client, url, _pools = health_socket
    entered, release = response_close_barrier
    response = await client.send(client.build_request("GET", url), stream=True)
    scope_ready, finished = asyncio.Event(), asyncio.Event()
    scope = None

    async def close_in_scope():
        nonlocal scope
        with anyio.CancelScope() as scope:
            scope_ready.set()
            await response.aclose()
        finished.set()

    closer = asyncio.create_task(close_in_scope())
    try:
        await asyncio.wait_for(scope_ready.wait(), 3)
        await asyncio.wait_for(entered.wait(), 3)
        scope.cancel()
        await asyncio.sleep(0)
        assert transport._current().in_flight == 1
        assert not finished.is_set()
        release.set()
        await asyncio.wait_for(closer, 3)
        assert finished.is_set()
        assert transport._current().in_flight == 0
        assert not transport.pool_client._transport._pool._requests
        await transport.shutdown()
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        release.set()
        await asyncio.gather(closer, return_exceptions=True)
        await response.aclose()


@pytest.mark.parametrize("operation", ["reset", "shutdown"])
async def test_cancelled_idle_pool_retirement_joins_socket_close(
    health_socket, monkeypatch, operation
):
    peer, transport, client, url, pools = health_socket
    assert (await client.get(url)).content == b"ok"
    entered, release = asyncio.Event(), asyncio.Event()
    original = AsyncHTTP11Connection.aclose
    closing_connections = []

    async def hold_close(connection):
        closing_connections.append(connection)
        entered.set()
        await release.wait()
        await original(connection)

    monkeypatch.setattr(AsyncHTTP11Connection, "aclose", hold_close)
    retire = asyncio.create_task(
        transport.reset(reason="test_cancelled_reset")
        if operation == "reset"
        else transport.shutdown()
    )
    try:
        await asyncio.wait_for(entered.wait(), 3)
        retire.cancel("stop retirement")
        await _wait_for_cancellation(retire)
        assert not retire.done(), "Retiring a pool must finish closing its idle sockets"
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(retire, 3)
        assert all(pool.is_closed for pool in pools)
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        release.set()
        await asyncio.gather(retire, return_exceptions=True)
        for connection in closing_connections:
            await original(connection)


@pytest.mark.parametrize("cancelled", [False, True], ids=["close-error", "cancel-and-close-error"])
async def test_cleanup_failure_is_observed_without_losing_cancellation(
    health_socket, monkeypatch, cancelled
):
    peer, transport, client, url, _pools = health_socket
    response = await client.send(client.build_request("GET", url), stream=True)
    entered, release = asyncio.Event(), asyncio.Event()
    original = AsyncHTTP11Connection._response_closed
    failure = httpx2.CloseError("fixture close failed after releasing socket")

    async def failing_close(connection):
        entered.set()
        await release.wait()
        await original(connection)
        raise failure

    monkeypatch.setattr(AsyncHTTP11Connection, "_response_closed", failing_close)
    closer = asyncio.create_task(response.aclose())
    try:
        await asyncio.wait_for(entered.wait(), 3)
        if cancelled:
            closer.cancel("caller stopped")
            await _wait_for_cancellation(closer)
        release.set()
        if cancelled:
            with pytest.raises(asyncio.CancelledError, match="caller stopped") as raised:
                await asyncio.wait_for(closer, 3)
            assert raised.value.__cause__ is failure, "Cleanup errors must be retrieved"
        else:
            with pytest.raises(httpx2.CloseError, match="fixture close failed"):
                await asyncio.wait_for(closer, 3)
        assert transport._current().in_flight == 0
        await transport.shutdown()
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        release.set()
        await asyncio.gather(closer, return_exceptions=True)


@pytest.mark.parametrize("failure", ["timeout", "disconnect"])
@pytest.mark.parametrize("phase", ["headers", "body"])
async def test_probe_deadline_during_internal_httpcore_cleanup_reclaims_socket(
    gateway_socket, monkeypatch, record_property, failure, phase
):
    peer, transport, _retry_client, base, _pools = gateway_socket
    entered, release = asyncio.Event(), asyncio.Event()
    original = AsyncHTTP11Connection._response_closed
    closing = []

    async def hold_close(connection):
        closing.append(connection)
        entered.set()
        # Keep HTTPcore's actual cleanup; only control when it may finish.
        await release.wait()
        await original(connection)

    monkeypatch.setattr(AsyncHTTP11Connection, "_response_closed", hold_close)
    monkeypatch.setattr(health, "GATEWAY_REQUEST_TIMEOUT", 0.05)
    _start_deadline_at_cleanup(monkeypatch, entered)
    paths = {
        ("timeout", "headers"): "/opening",
        ("timeout", "body"): "/idle",
        ("disconnect", "headers"): "/disconnect-opening",
        ("disconnect", "body"): "/disconnect-body",
    }
    path = paths[failure, phase]
    client = httpx2.AsyncClient(
        transport=transport, timeout=httpx2.Timeout(3, read=0.05 if failure == "timeout" else 3)
    )
    probe_task = None

    async def probe():
        nonlocal probe_task
        probe_task = asyncio.current_task()
        return await health._request_probe(
            lambda: client.get(base + path), success=lambda status: status == 200
        )

    group = asyncio.create_task(health._run_probe_group({"gateway": probe}))
    try:
        await asyncio.wait_for(entered.wait(), 3)
        pool = transport._current()
        await _wait_for_cancellation(probe_task)
        probe_task.cancel("repeated probe cancellation")
        await asyncio.sleep(0)
        retained_during_cleanup = pool.in_flight
        joined_cleanup = not group.done()
        release.set()
        results = await asyncio.wait_for(group, 3)
        assert results["gateway"].reason == "timeout"
        core = pool.client._transport._pool
        # Check before shutting down the pool: shutdown must not hide a leak.
        states = _client_socket_states(peer.port)
        record_property("owned_socket_states_after_probe", states)
        record_property("httpcore_connections_after_probe", [c.info() for c in core.connections])
        assert pool.in_flight == 0
        assert not core._requests
        assert not core.connections, "HTTPcore must not retain an ACTIVE failed connection"
        await peer.drained()
        assert states in (None, [])
        assert retained_during_cleanup == 1
        assert joined_cleanup, "A probe deadline must join HTTPcore's internal cleanup"
        assert peer.calls[path] == 1, "Cancellation must not retry the failed request"
        assert transport._recycler.consecutive_failures == 0
    finally:
        release.set()
        if not group.done():
            group.cancel()
        await asyncio.gather(group, return_exceptions=True)
        # Reclaim deliberately broken pre-fix sockets even when an assertion fails.
        for connection in closing:
            await original(connection)
        await client.aclose()


async def test_cancellation_as_headers_arrive_closes_unclaimed_response(gateway_socket):
    peer, transport, _retry_client, base, _pools = gateway_socket
    client = httpx2.AsyncClient(transport=transport, timeout=3)
    sender = None

    async def trace(event, _info):
        if event == "http11.receive_response_headers.complete":
            sender.cancel("cancel at response handoff")

    async def send():
        return await client.send(
            client.build_request("GET", base + "/ok", extensions={"trace": trace}), stream=True
        )

    sender = asyncio.create_task(send())
    try:
        with pytest.raises(asyncio.CancelledError, match="cancel at response handoff"):
            await asyncio.wait_for(sender, 3)
        pool = transport._current()
        assert pool.in_flight == 0, "A response lost to cancellation still needs an owner"
        assert not pool.client._transport._pool._requests
        assert not pool.client._transport._pool.connections
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        await asyncio.gather(sender, return_exceptions=True)
        # The pre-fix counter may retain this pool forever; reclaim the test sockets.
        for pool_client in _pools:
            await pool_client.aclose()
        await client.aclose()


@pytest.mark.parametrize("phase", ["opening", "idle"])
async def test_anyio_cancellation_stops_http_work_and_joins_cleanup(gateway_socket, phase):
    peer, transport, _retry_client, base, _pools = gateway_socket
    client = httpx2.AsyncClient(transport=transport, timeout=30)
    ready = asyncio.Event()
    scope = None
    event_name = (
        "http11.receive_response_headers.started"
        if phase == "opening"
        else "http11.receive_response_body.started"
    )

    async def trace(event, _info):
        if event == event_name:
            ready.set()

    async def request():
        nonlocal scope
        with anyio.CancelScope() as scope:
            await client.get(base + "/" + phase, extensions={"trace": trace})

    task = asyncio.create_task(request())
    try:
        await asyncio.wait_for(ready.wait(), 3)
        scope.cancel()
        # Cancellation must interrupt the read, not wait for its 30s timeout.
        await asyncio.wait_for(task, 3)
        assert scope.cancelled_caught
        pool = transport._current()
        assert pool.in_flight == 0
        assert not pool.client._transport._pool._requests
        assert not pool.client._transport._pool.connections
        await peer.drained()
        assert _client_socket_states(peer.port) in (None, [])
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await client.aclose()
