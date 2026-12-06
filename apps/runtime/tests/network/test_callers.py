"""Pin the indirect client paths that a direct-call grep misses."""

import ast
from pathlib import Path

import httpx2
import pytest
from local_runtime.auth.facade import AuthFacade
from local_runtime.mcp.http_client import runtime_mcp_http_client_factory
from local_runtime.network import http as network
from local_runtime.settings import RuntimeSettings


@pytest.fixture
async def requests(monkeypatch):
    seen = []

    async def handler(request):
        seen.append(request)
        return httpx2.Response(200, json={"ok": True, "user": {"id": "user-1"}})

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    yield seen
    await transport.shutdown()


async def test_supabase_auth_operations_use_runtime_transport(tmp_path, requests):
    facade = AuthFacade(
        RuntimeSettings(
            default_cwd=tmp_path,
            auth_path=tmp_path / "auth.json",
            supabase_url="https://project.supabase.example",
            supabase_anon_key="anon-key",
        ),
        db=None,
        session_factory=None,
    )
    client = facade.supabase
    await client.send_magic_link(email="a@example.com", redirect_to="http://127.0.0.1/cb", code_challenge="c")
    await client.get_user("fixture-session")
    await client.sign_out("fixture-session")
    assert [request.url.path for request in requests] == ["/auth/v1/otp", "/auth/v1/user", "/auth/v1/logout"]
    assert all(request.url.host == "project.supabase.example" for request in requests)
    assert all(request.headers["apikey"] == "anon-key" for request in requests)
    assert requests[-1].headers["authorization"] == "Bearer fixture-session"


async def test_mcp_http_sessions_get_fresh_clients_on_the_runtime_transport(requests):
    # FastMCP builds a client per MCP session and closes it when the session
    # ends, so a reconnect needs a NEW client — on the process transport, with
    # the server's headers and the session's timeout.
    factory = runtime_mcp_http_client_factory(timeout=5)
    clients = []
    for _ in range(2):
        async with factory(
            headers={"Authorization": "Bearer mcp-token"},
            timeout=httpx2.Timeout(30, read=300),
            follow_redirects=True,
        ) as client:
            clients.append(client)
            await client.post("https://mcp.example/mcp")
        assert client.is_closed
    assert clients[0] is not clients[1]
    assert all(request.headers["Authorization"] == "Bearer mcp-token" for request in requests)
    assert all(request.extensions["timeout"]["read"] == 300 for request in requests)
    assert len(requests) == 2  # both went through the runtime transport


async def test_mcp_http_sessions_keep_the_callers_connect_budget(requests):
    # FastMCP passes its own timeout to every client it builds (30 s to
    # connect for streamable HTTP, 300 s for SSE). Only its read budget is the
    # session's; the caller's connect budget must still bound a dead server.
    factory = runtime_mcp_http_client_factory(timeout=httpx2.Timeout(5, read=300))
    for fastmcp_timeout in (httpx2.Timeout(30, read=300), httpx2.Timeout(300, read=120)):
        async with factory(timeout=fastmcp_timeout) as client:
            await client.post("https://mcp.example/mcp")
    assert [request.extensions["timeout"] for request in requests] == [
        {"connect": 5, "read": 300, "write": 5, "pool": 5},
        {"connect": 5, "read": 120, "write": 5, "pool": 5},
    ]


def test_runtime_has_no_unmanaged_http_clients():
    root = Path(__file__).parents[2] / "local_runtime"
    # These adapters wrap the process transport or an explicitly injected test transport.
    adapters = {
        "llm/retry_transport.py",
        "mcp/desktop.py",
        "skills/aif_archive.py",
    }
    offenders = []
    for path in root.rglob("*.py"):
        relative = path.relative_to(root).as_posix()
        if relative == "network/http.py":
            continue
        tree = ast.parse(path.read_text())
        aliases = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                aliases.update({item.asname or item.name: item.name for item in node.names})
            elif isinstance(node, ast.ImportFrom):
                aliases.update(
                    {item.asname or item.name: f"{node.module}.{item.name}" for item in node.names}
                )
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            target = ast.unparse(node.func)
            prefix, dot, suffix = target.partition(".")
            target = aliases.get(prefix, prefix) + (dot + suffix if dot else "")
            if target in {
                *(
                    f"{lib}.{name}"
                    for lib in ("httpx", "httpx2")
                    for name in ("AsyncClient", "Client", "get", "post", "stream", "AsyncHTTPTransport")
                ),
                "aiohttp.ClientSession",
            }:
                if (
                    relative in adapters
                    and target in {"httpx.AsyncClient", "httpx2.AsyncClient"}
                    and any(k.arg == "transport" for k in node.keywords)
                ):
                    continue
                offenders.append(f"{relative}:{node.lineno}: {target}")
    assert offenders == []


async def test_loopback_bypasses_proxy_transport(monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.example:8123")
    monkeypatch.setenv("NO_PROXY", "")
    client = httpx2.AsyncClient()
    try:
        pool = network._Pool(client)
        for host in ["127.0.0.1", "127.0.0.2", "localhost", "[::1]"]:
            assert pool.route(httpx2.URL(f"http://{host}/health")) is client._transport
        assert pool.route(httpx2.URL("http://remote.example")) is not client._transport
    finally:
        await client.aclose()


async def test_discovery_sdk_uses_injected_policy_and_keeps_cache(monkeypatch):
    from cairnly_sdk.discovery.locator import ServiceLocator

    seen = []

    async def handler(request):
        seen.append(request)
        return httpx2.Response(200, json={"api-gateway": {"url": "https://gateway.example"}})

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    try:
        async with ServiceLocator(
            "https://registry.example", http_client_factory=network.make_http_client
        ) as locator:
            assert await locator.resolve("api-gateway") == "https://gateway.example"
            assert await locator.resolve("api-gateway") == "https://gateway.example"
            assert locator._session is None
        assert len(seen) == 1
    finally:
        await transport.shutdown()


def test_sync_probe_and_local_control_use_explicit_network_policy():
    from local_runtime.network.tls import ssl_context

    with network.make_sync_http_client(timeout=3) as client:
        assert client._transport._pool._ssl_context is ssl_context()
        assert client.trust_env is True
        assert client.timeout.connect == 3
    with network.make_local_sync_http_client(timeout=5) as client:
        assert client.trust_env is False
        assert client.timeout.connect == 5


def test_parsed_custom_mcp_servers_ride_the_runtime_transport():
    from fastmcp.client.transports import SSETransport, StreamableHttpTransport
    from local_runtime.mcp.lifecycle import parse_mcp_servers

    servers = parse_mcp_servers(
        {
            "mcpServers": {
                "custom": {
                    "url": "https://mcp.example/mcp",
                    "headers": {"Authorization": "Bearer fixture"},
                }
            }
        },
        source="test",
    )
    server = servers.instances["custom"]
    transport = server.client.transport
    assert isinstance(transport, StreamableHttpTransport)
    assert transport.headers == {"Authorization": "Bearer fixture"}
    assert transport.httpx_client_factory.__qualname__.startswith(
        "runtime_mcp_http_client_factory"
    )

    sse = parse_mcp_servers(
        {"mcpServers": {"events": {"url": "https://mcp.example/sse"}}}, source="test"
    ).instances["events"]
    assert isinstance(sse.client.transport, SSETransport)
    assert sse.client.transport.httpx_client_factory.__qualname__.startswith(
        "runtime_mcp_http_client_factory"
    )
