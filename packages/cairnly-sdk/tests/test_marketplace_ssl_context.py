"""The transport constructor parameter must reach the pooled httpx2 client.

Embedders behind TLS inspection or a corporate proxy (the runtime passes its
process-wide transport from local_runtime.network.http) rely on this; `None`
keeps httpx2 defaults for everyone else.
"""

from __future__ import annotations

import ssl

import httpx2
import pytest

from cairnly_sdk.marketplace import Marketplacer


@pytest.mark.asyncio
async def test_transport_reaches_the_pooled_client() -> None:
    async def handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json={})

    transport = httpx2.MockTransport(handler)
    client = Marketplacer("http://marketplace.local", transport=transport)

    pooled = await client._get_client()

    assert pooled._transport is transport
    await client.close()


@pytest.mark.asyncio
async def test_no_transport_keeps_httpx_default_verification() -> None:
    client = Marketplacer("http://marketplace.local")

    pooled = await client._get_client()

    # Default path: `transport` was not passed at all, so httpx2 builds its own
    # with verification ON via certifi and the proxy environment honoured.
    assert isinstance(pooled._transport, httpx2.AsyncHTTPTransport)
    assert pooled._transport._pool._ssl_context.verify_mode is ssl.CERT_REQUIRED
    await client.close()
