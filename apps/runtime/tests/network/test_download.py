import itertools
import re
from urllib.parse import urlparse

import httpx2
import pytest
from local_runtime.network import http as network
from local_runtime.network.download import download_failure, safe_download
from pydantic_ai import _ssrf


@pytest.fixture
async def download_transport(monkeypatch):
    requests = []
    responses = []

    async def handler(request):
        requests.append(request)
        response = responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    yield requests, responses
    await transport.shutdown()


async def test_web_download_pins_address_and_sni_and_revalidates_redirect(
    monkeypatch, download_transport
):
    requests, responses = download_transport
    checked = []

    async def resolve(url, allow_local):
        checked.append(url)
        parsed = urlparse(url)
        return _ssrf.ResolvedUrl(
            resolved_ip="8.8.8.8",
            hostname=parsed.hostname,
            port=443,
            is_https=True,
            path=parsed.path,
        )

    monkeypatch.setattr(_ssrf, "validate_and_resolve_url", resolve)
    responses.extend(
        [
            httpx2.Response(
                302,
                headers={
                    "Location": "https://second.example/final",
                    "Set-Cookie": "private=fixture; Path=/",
                },
            ),
            httpx2.Response(200, text="done"),
        ]
    )
    result = await safe_download(
        "https://first.example/start",
        headers={"Authorization": "Bearer fixture", "Cookie": "session=fixture"},
    )
    assert result.text == "done"
    assert checked == ["https://first.example/start", "https://second.example/final"]
    assert all(request.url.host == "8.8.8.8" for request in requests)
    assert requests[0].headers["Host"] == "first.example"
    assert requests[0].extensions["sni_hostname"] == "first.example"
    assert requests[1].headers["Host"] == "second.example"
    assert "Authorization" not in requests[1].headers
    assert "Cookie" not in requests[1].headers


async def test_web_download_names_the_agent_unless_the_caller_does(monkeypatch, download_transport):
    requests, responses = download_transport

    async def resolve(url, allow_local):
        parsed = urlparse(url)
        return _ssrf.ResolvedUrl(
            resolved_ip="8.8.8.8", hostname=parsed.hostname, port=443, is_https=True, path=parsed.path
        )

    monkeypatch.setattr(_ssrf, "validate_and_resolve_url", resolve)
    from local_runtime.network import download

    monkeypatch.setattr("local_runtime.settings.PROD_WEB_CLIENT_BFF_URL", "https://cairnly.example")
    # Uncached for this test, so the contact URL above is the one it reads.
    monkeypatch.setattr(download, "agent_user_agent", download.agent_user_agent.__wrapped__)
    responses.extend([httpx2.Response(200, text="one"), httpx2.Response(200, text="two")])

    await safe_download("https://commons.example/wiki/Logo.svg")
    await safe_download("https://api.example/data", headers={"user-agent": "custom/1"})

    # Sites such as Wikimedia refuse generic clients: a name, version and contact URL.
    assert re.fullmatch(r"Cairnly/\S+ \(\+https?://\S+\) httpx2/\S+", requests[0].headers["User-Agent"])
    assert requests[1].headers["User-Agent"] == "custom/1"


@pytest.mark.parametrize(
    "url,allow_local",
    [
        ("http://127.0.0.1/admin", False),
        ("http://169.254.169.254/latest/meta-data", True),
        ("file:///etc/passwd", False),
    ],
)
async def test_web_download_keeps_ssrf_guards(url, allow_local, download_transport):
    requests, _ = download_transport
    with pytest.raises(ValueError):
        await safe_download(url, allow_local=allow_local)
    assert requests == []


async def test_web_download_rejects_redirect_to_private_target(download_transport):
    requests, responses = download_transport
    responses.append(httpx2.Response(302, headers={"Location": "http://127.0.0.1/admin"}))
    with pytest.raises(ValueError):
        await safe_download("http://8.8.8.8/start")
    assert len(requests) == 1


def test_a_failed_download_says_what_happened() -> None:
    request = httpx2.Request("GET", "https://8.8.8.8/logo.png")
    forbidden = httpx2.HTTPStatusError(
        "Client error '403 Forbidden' for url 'https://8.8.8.8/logo.png'",
        request=request,
        response=httpx2.Response(403, request=request),
    )

    # A connect timeout has no message of its own.
    assert "did not answer in time" in download_failure(httpx2.ConnectTimeout(""))
    assert download_failure(forbidden) == "the server answered 403 Forbidden"
    assert download_failure(ValueError("Too many redirects")) == "Too many redirects"
    assert download_failure(httpx2.ConnectError("")) == "ConnectError"


async def test_a_connection_that_fails_to_open_is_tried_once_more_on_a_fresh_address(
    monkeypatch, download_transport
):
    requests, responses = download_transport
    addresses = itertools.cycle(["8.8.8.8", "8.8.4.4"])

    async def resolve(url, allow_local):
        parsed = urlparse(url)
        return _ssrf.ResolvedUrl(
            resolved_ip=next(addresses), hostname=parsed.hostname, port=443, is_https=True, path=parsed.path
        )

    monkeypatch.setattr(_ssrf, "validate_and_resolve_url", resolve)
    responses.extend([httpx2.ConnectTimeout(""), httpx2.Response(200, text="image")])

    result = await safe_download("https://cdn.example/car.png")

    assert result.text == "image"
    assert [request.url.host for request in requests] == ["8.8.8.8", "8.8.4.4"], "re-resolved for the retry"

    responses.extend([httpx2.ConnectError(""), httpx2.ConnectError("")])
    with pytest.raises(httpx2.ConnectError):
        await safe_download("https://cdn.example/car.png")
