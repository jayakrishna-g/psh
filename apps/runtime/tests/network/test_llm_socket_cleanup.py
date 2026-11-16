"""Real gateway sockets exercise response ownership, cancellation, and retries.

The fixture never contacts a hosted service or uses Runtime credentials. Linux
also checks the process's socket inodes rather than trusting pool counters.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import ssl
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx2
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.network.http import RuntimeTransport


def _tls_contexts(tmp_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = tmp_path / "cert.pem", tmp_path / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert_path, key_path)
    return server, ssl.create_default_context(cafile=str(cert_path))


class GatewayPeer:
    def __init__(self):
        self.calls = Counter()
        self.requests = asyncio.Queue()
        self.tasks = set()
        self.writers = set()
        self.changed = asyncio.Event()
        self.errors = []
        self.port = 0
        self.connections = 0

    async def serve(self, reader, writer):
        self.connections += 1
        self.tasks.add(asyncio.current_task())
        self.writers.add(writer)
        try:
            while True:
                raw = await reader.readuntil(b"\r\n\r\n")
                path = raw.split(b" ", 2)[1].decode()
                length = next(
                    (
                        int(line.split(b":", 1)[1])
                        for line in raw.split(b"\r\n")
                        if line.lower().startswith(b"content-length:")
                    ),
                    0,
                )
                body = await reader.readexactly(length)
                if path == "/v1/chat/completions":
                    path = "/" + json.loads(body)["model"]
                self.calls[path] += 1
                self.requests.put_nowait(path)
                if path == "/opening":
                    await reader.read()
                    return
                if path == "/disconnect-opening":
                    return
                if path == "/complete":
                    # A whole OpenAI stream, then wait for the next request on
                    # this connection (keep-alive).
                    for event in (
                        b'data: {"id":"fixture","object":"chat.completion.chunk","created":1,'
                        b'"model":"fixture","choices":[{"index":0,"delta":{"content":"hi"},'
                        b'"finish_reason":"stop"}]}\n\n',
                        b"data: [DONE]\n\n",
                    ):
                        writer.write(
                            (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                             b"Transfer-Encoding: chunked\r\n\r\n" if event.startswith(b'data: {') else b"")
                            + f"{len(event):x}\r\n".encode() + event + b"\r\n"
                        )
                        await writer.drain()
                    writer.write(b"0\r\n\r\n")
                    await writer.drain()
                    continue
                if path == "/unclosed-control":
                    writer.write(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                    await writer.drain()
                    writer.write_eof()
                    await reader.read()
                    return
                if path in {"/idle", "/partial", "/burst", "/disconnect-body"}:
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                        b"Transfer-Encoding: chunked\r\n\r\n"
                    )
                    if path != "/idle":
                        payload = (
                            b"data: "
                            + json.dumps(
                                {
                                    "id": "fixture",
                                    "object": "chat.completion.chunk",
                                    "created": 1720000000,
                                    "model": "fixture",
                                    "choices": [
                                        {
                                            "index": 0,
                                            "delta": {"content": "hello"},
                                            "finish_reason": None,
                                        }
                                    ],
                                }
                            ).encode()
                            + b"\n\n"
                        )
                        chunk = f"{len(payload):x}\r\n".encode() + payload + b"\r\n"
                        writer.write(chunk * (1000 if path == "/burst" else 1))
                    await writer.drain()
                    if path == "/disconnect-body":
                        return
                    await reader.read()
                    return
                status = (
                    504
                    if path in {"/504", "/504-unread"}
                    or (path == "/504-then-ok" and self.calls[path] % 5 != 0)
                    else 200
                )
                body = b'{"error":{"message":"gateway timed out"}}' if status == 504 else b"ok"
                declared = 1000 if path == "/504-unread" else len(body)
                writer.write(
                    f"HTTP/1.1 {status} fixture\r\nContent-Length: {declared}\r\n"
                    "Retry-After: 0\r\n\r\n".encode()
                )
                if path != "/504-unread":
                    writer.write(body)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        except Exception as exc:
            self.errors.append(exc)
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
                if self.tasks:
                    await self.changed.wait()
        assert not self.errors


def _client_socket_states(port):
    """Owned IPv4 sockets connected to this fixture; Linux only."""
    if not Path("/proc/net/tcp").exists():
        return None
    owned = set()
    for fd in Path("/proc/self/fd").iterdir():
        try:
            link = os.readlink(fd)
        except FileNotFoundError:
            continue
        if link.startswith("socket:["):
            owned.add(link[8:-1])
    return [
        line.split()[3]
        for line in Path("/proc/net/tcp").read_text().splitlines()[1:]
        if line.split()[9] in owned and int(line.split()[2].split(":")[1], 16) == port
    ]


@pytest.fixture(params=["tcp", "tls"])
async def gateway_socket(request, tmp_path):
    server_tls, client_tls = _tls_contexts(tmp_path) if request.param == "tls" else (None, True)
    peer = GatewayPeer()
    pools = []

    def build_pool():
        pool = httpx2.AsyncClient(
            verify=client_tls,
            trust_env=False,
            limits=httpx2.Limits(max_connections=None, max_keepalive_connections=20),
        )
        pools.append(pool)
        return pool

    transport = RuntimeTransport(build_pool=build_pool)

    async def no_sleep(_delay):
        await asyncio.sleep(0)

    client = make_llm_http_client(wrapped_transport=transport, sleep=no_sleep)
    client.timeout = httpx2.Timeout(3)
    server = await asyncio.start_server(peer.serve, "127.0.0.1", 0, ssl=server_tls)
    peer.port = server.sockets[0].getsockname()[1]
    base = f"{'https' if server_tls else 'http'}://127.0.0.1:{peer.port}"
    try:
        yield peer, transport, client, base, pools
    finally:
        await client.aclose()
        await transport.shutdown()
        server.close()
        await server.wait_closed()
        for writer in tuple(peer.writers):
            writer.close()
        await asyncio.gather(*tuple(peer.tasks), return_exceptions=True)


async def _assert_drained(peer, transport, pools):
    assert all(pool.is_closed for pool in pools)
    await peer.drained()
    states = _client_socket_states(peer.port)
    assert states is None or states == [], f"owned client sockets remain: {states}"


@pytest.mark.parametrize("path", ["/opening", "/idle", "/partial"])
@pytest.mark.parametrize("retire", [False, True])
async def test_cancellation_releases_gateway_sockets(gateway_socket, path, retire):
    peer, transport, client, base, pools = gateway_socket
    ready = asyncio.Event()

    async def consume():
        async with client.stream("POST", base + path, content=b"dummy") as response:
            if path == "/idle":
                ready.set()
            async for _ in response.aiter_bytes():
                ready.set()

    for _ in range(12):
        ready.clear()
        task = asyncio.create_task(consume())
        assert await asyncio.wait_for(peer.requests.get(), 3) == path
        if path != "/opening":
            await asyncio.wait_for(ready.wait(), 3)
        pool = transport._current()
        if retire:
            await transport.reset(reason="fixture_active_stream")
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 3)
        assert pool.in_flight == 0
        await peer.drained()
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


@pytest.mark.parametrize("path", ["/504", "/504-unread", "/504-then-ok"])
async def test_504_retries_close_every_rejected_response(gateway_socket, path):
    peer, transport, client, base, pools = gateway_socket
    for _ in range(12):
        if path == "/504-then-ok":
            assert (await client.post(base + path, content=b"dummy")).text == "ok"
        else:
            with pytest.raises(httpx2.HTTPStatusError) as failure:
                await client.post(base + path, content=b"dummy")
            assert failure.value.response.status_code == 504
            assert failure.value.response.is_closed
        assert transport._current().in_flight == 0
    assert peer.calls[path] == 60
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


async def test_gateway_disconnect_during_opening_closes_each_attempt(gateway_socket):
    peer, transport, client, base, pools = gateway_socket
    for _ in range(12):
        with pytest.raises(httpx2.RemoteProtocolError):
            await client.post(base + "/disconnect-opening", content=b"dummy")
        assert transport._current().in_flight == 0
    assert peer.calls["/disconnect-opening"] == 60
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


async def test_gateway_disconnect_after_partial_data_does_not_transport_replay(gateway_socket):
    peer, transport, client, base, pools = gateway_socket
    for _ in range(12):
        async with client.stream("POST", base + "/disconnect-body", content=b"dummy") as response:
            chunks = response.aiter_bytes()
            assert b"hello" in await anext(chunks)
            await transport.reset(reason="fixture_partial_stream")
            with pytest.raises(httpx2.RemoteProtocolError):
                await anext(chunks)
    assert peer.calls["/disconnect-body"] == 12
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


async def test_cancel_during_504_backoff_does_not_leave_a_response_or_retry(gateway_socket):
    peer, transport, _, base, pools = gateway_socket
    sleeping = asyncio.Event()

    async def hold_backoff(_delay):
        sleeping.set()
        await asyncio.Event().wait()

    async with make_llm_http_client(wrapped_transport=transport, sleep=hold_backoff) as client:
        task = asyncio.create_task(client.post(base + "/504-unread", content=b"dummy"))
        await asyncio.wait_for(sleeping.wait(), 3)
        assert transport._current().in_flight == 0
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert peer.calls["/504-unread"] == 1
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


async def test_unclosed_response_control_detects_close_wait_without_blocking_fresh_requests(
    gateway_socket,
):
    peer, transport, client, base, pools = gateway_socket
    if base.startswith("https") or _client_socket_states(peer.port) is None:
        pytest.skip("Linux raw TCP control for the socket-state observer")
    response = await client.send(
        client.build_request("GET", base + "/unclosed-control"), stream=True
    )
    try:
        async with asyncio.timeout(3):
            while "08" not in _client_socket_states(peer.port):
                await asyncio.sleep(0.01)
        pool = transport._current()
        await transport.reset(reason="fixture_deliberately_unclosed")
        assert pool.in_flight == 1
        assert (await client.get(base + "/healthy")).text == "ok"
        assert "08" in _client_socket_states(peer.port)
    finally:
        await response.aclose()
        await transport.shutdown()
    assert pool.in_flight == 0
    await _assert_drained(peer, transport, pools)


async def test_openai_streams_reuse_one_gateway_connection(gateway_socket):
    """The OpenAI SDK stops at [DONE]; the rest of the body is read so the socket is pooled."""
    from openai import AsyncOpenAI

    peer, transport, client, base, pools = gateway_socket
    sdk = AsyncOpenAI(base_url=base + "/v1", api_key="fixture", http_client=client, max_retries=0)
    for _ in range(5):
        stream = await sdk.chat.completions.create(
            model="complete", messages=[{"role": "user", "content": "hi"}], stream=True
        )
        chunks = [chunk async for chunk in stream]
        assert chunks[0].choices[0].delta.content == "hi"
    assert peer.calls["/complete"] == 5
    assert peer.connections == 1
    await client.aclose()
    await transport.shutdown()
    await _assert_drained(peer, transport, pools)


def test_runtime_pool_keeps_idle_connections_for_a_minute():
    from local_runtime.network.http import RUNTIME_KEEPALIVE_EXPIRY_SECONDS, _build_pool_client

    pool = _build_pool_client()
    assert RUNTIME_KEEPALIVE_EXPIRY_SECONDS == 60.0
    assert pool._transport._pool._keepalive_expiry == 60.0
