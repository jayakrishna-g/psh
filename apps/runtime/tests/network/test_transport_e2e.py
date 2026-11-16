"""Real sockets pin capacity and TLS identity across independent HTTP clients."""

import asyncio
import ssl
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse

import httpx2
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from local_runtime.network import http as network
from local_runtime.network.download import safe_download
from pydantic_ai import _ssrf


@asynccontextmanager
async def http_peer(tls=None):
    writers = set()
    requests = []

    async def serve(reader, writer):
        writers.add(writer)
        try:
            while True:
                try:
                    raw = await reader.readuntil(b"\r\n\r\n")
                except (asyncio.IncompleteReadError, ConnectionError):
                    break
                requests.append(raw)
                if b"/stream " in raw:
                    writer.write(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                    await writer.drain()
                    await reader.read()
                    break
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                await writer.drain()
        finally:
            writers.discard(writer)
            writer.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0, ssl=tls)
    try:
        yield server.sockets[0].getsockname()[1], requests
    finally:
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
        await asyncio.gather(
            *(writer.wait_closed() for writer in list(writers)), return_exceptions=True
        )


async def test_open_streams_do_not_impose_a_process_wide_100_connection_limit():
    transport = network.RuntimeTransport()
    responses = []
    async with http_peer() as (port, _):
        base = f"http://127.0.0.1:{port}"
        async with (
            httpx2.AsyncClient(transport=transport, timeout=2) as streams,
            httpx2.AsyncClient(transport=transport, timeout=0.5) as control,
        ):
            try:
                for _ in range(100):
                    responses.append(
                        await streams.send(
                            streams.build_request("GET", base + "/stream"), stream=True
                        )
                    )
                assert (await control.get(base + "/control")).status_code == 200
                # Opening another stream must also work, not just control requests.
                responses.append(
                    await streams.send(streams.build_request("GET", base + "/stream"), stream=True)
                )
            finally:
                for response in responses:
                    await response.aclose()
                await transport.shutdown()


@pytest.fixture
def hostname_tls(tmp_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "alpha.example")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("alpha.example")]), critical=False)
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
    client = ssl.create_default_context(cafile=str(cert_path))
    return server, client


async def test_pinned_downloads_validate_each_hostname_sharing_an_ip(monkeypatch, hostname_tls):
    server_tls, client_tls = hostname_tls
    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(verify=client_tls, trust_env=False)
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    async with http_peer(server_tls) as (port, requests):

        async def resolve(url, allow_local):
            parsed = urlparse(url)
            return _ssrf.ResolvedUrl(
                resolved_ip="127.0.0.1",
                hostname=parsed.hostname,
                port=port,
                is_https=True,
                path=parsed.path,
            )

        monkeypatch.setattr(_ssrf, "validate_and_resolve_url", resolve)
        try:
            assert (await safe_download(f"https://alpha.example:{port}/")).status_code == 200
            with pytest.raises(httpx2.ConnectError, match="(?i)(certificate|hostname)"):
                await safe_download(f"https://beta.example:{port}/")
            assert len(requests) == 1  # No HTTP request went to an unauthenticated hostname.
            assert (await safe_download(f"https://alpha.example:{port}/again")).status_code == 200
        finally:
            await transport.shutdown()
