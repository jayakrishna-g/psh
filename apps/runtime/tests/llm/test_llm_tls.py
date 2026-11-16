"""TLS trust must reach the clients that carry LLM traffic.

The 2026-09-07 incident showed the runtime's OpenSSL stack rejecting
enterprise-resigned chains while SChannel on the same host accepted them.
``network/tls.py`` exists to close that gap, but an httpx client built with an
explicit ``transport=`` **ignores** ``verify=`` entirely — the transport owns
TLS. The LLM retry client always passes a transport, so its trust must be
injected into the transport's connection pool, not into the client. These tests
pin that wiring so the gap cannot silently reopen.
"""

from __future__ import annotations

import ssl

import httpx2
import pytest
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.network import tls as tls_module
from local_runtime.network.http import (
    RuntimeTransport,
    runtime_transport,
    shutdown_runtime_transport,
)


@pytest.fixture(autouse=True)
async def _fresh_transport() -> None:
    """The transport is process-wide; rebuild it so it reflects this test's context."""

    await shutdown_runtime_transport()
    tls_module.reset_ssl_context()
    yield
    await shutdown_runtime_transport()
    tls_module.reset_ssl_context()


def _inner_transport(client: httpx2.AsyncClient) -> object:
    """The transport under the retry, budget and drain-on-close layers."""

    transport = client._transport
    for _ in range(3):
        transport = getattr(transport, "wrapped", None)
    return transport


def _pool_ssl_context(client: httpx2.AsyncClient) -> ssl.SSLContext:
    """The SSLContext the client's connection pool actually verifies with."""

    wrapped = _inner_transport(client)
    assert isinstance(wrapped, RuntimeTransport)
    return wrapped.pool_client._transport._pool._ssl_context


@pytest.mark.asyncio
async def test_llm_client_trusts_the_process_tls_context() -> None:
    """The retry client's inner transport must carry network/tls's context.

    ``verify=`` on the client would be a no-op here because a transport is
    always supplied, so the assertion reads the pool's own context.
    """

    client = make_llm_http_client()
    try:
        pool_context = _pool_ssl_context(client)
        assert pool_context is tls_module.ssl_context()
        assert pool_context.verify_mode is ssl.CERT_REQUIRED
        assert pool_context.check_hostname is True
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_llm_client_tls_context_survives_egress_rebuilds() -> None:
    """Every rebuilt client re-derives trust from the shared context.

    The context is process-cached in network/tls, so successive clients — the
    ones the egress recycler builds after a VPN transition — must all land on
    the same trusted context rather than a fresh certifi-only one.
    """

    first = make_llm_http_client()
    second = make_llm_http_client()
    try:
        assert _pool_ssl_context(first) is _pool_ssl_context(second)
    finally:
        await first.aclose()
        await second.aclose()


@pytest.mark.asyncio
async def test_explicit_wrapped_transport_is_honored_verbatim() -> None:
    """Tests that inject a MockTransport keep it as the inner transport."""

    calls: list[str] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        calls.append(str(request.url))
        return httpx2.Response(200, request=request)

    client = make_llm_http_client(wrapped_transport=httpx2.MockTransport(handler))
    try:
        assert isinstance(_inner_transport(client), httpx2.MockTransport)

        response = await client.get("https://provider.test/v1/chat/completions")
        assert response.status_code == 200
        assert calls == ["https://provider.test/v1/chat/completions"]
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_discovery_clients_use_process_tls_context(monkeypatch) -> None:
    """Model-discovery GETs must verify with the same trust policy.

    Discovery builds short-lived clients; each one must ride the process
    transport so an enterprise CA and the corporate proxy are honored there
    too. The transport is swapped for a mock so the test never leaves the
    machine.
    """

    from local_runtime.llm import clients as llm_clients_module
    from local_runtime.llm.presets import provider_preset

    seen: list[object] = []
    real_async_client = httpx2.AsyncClient

    async def handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, request=request, json={"data": []})

    class RecordingAsyncClient(real_async_client):
        def __init__(self, *args, **kwargs):
            seen.append(kwargs.get("transport"))
            kwargs["transport"] = httpx2.MockTransport(handler)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(llm_clients_module.httpx2, "AsyncClient", RecordingAsyncClient)

    provider = llm_clients_module.LlmProviderConfig(
        id="openai",
        kind="openai",
        display_name="OpenAI",
        api_key="test-key",
        models=[],
    )
    client = llm_clients_module.OpenAICompatibleLlmClient(
        http_client_factory=lambda _provider_id: make_llm_http_client()
    )

    discovered = await client.discover_models(provider, provider_preset("openai"), None)

    assert discovered == []
    assert seen == [runtime_transport()]
