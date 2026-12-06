"""The desktop MCP host: per-request endpoint resolution + per-chat connections.

The headline behavior: the desktop relaunches on a NEW port with a NEW token, and
that is absorbed by connections that are already live — no reconnect, no eviction,
no agent rebuild. That works because the endpoint is resolved inside the HTTP
layer per request, not captured when the transport connects.

The rest: each chat owns one connection, reused across its builds (the routing
context is baked into the headers, so chats never share); failures omit the
toolset rather than failing the chat build; closing the chat releases it.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from local_runtime.chat.services import ChatServices
from local_runtime.mcp import desktop as desktop_module
from local_runtime.mcp.desktop import (
    DESKTOP_MCP_SERVER_ID,
    DesktopMcpConnection,
    DesktopMcpEndpoint,
    DesktopMcpHost,
    DesktopRetargetingTransport,
    build_desktop_toolset,
)

# ── The load-bearing piece: per-request endpoint resolution ──────────────────


@pytest.mark.asyncio
async def test_requests_follow_the_desktop_across_a_restart() -> None:
    # One client, built once. The desktop then relaunches on a new port with a
    # new token — and the SAME client must start hitting the new host, because
    # neither the URL nor the token was ever captured at connect time.
    seen: list[tuple[str, str | None, str | None]] = []

    async def record(request: httpx2.Request) -> httpx2.Response:
        seen.append(
            (
                str(request.url),
                request.headers.get("authorization"),
                request.headers.get("host"),
            )
        )
        return httpx2.Response(200, json={})

    endpoint = DesktopMcpEndpoint(
        DesktopMcpConnection(url="http://127.0.0.1:49231/mcp", token="tok-1")
    )
    transport = DesktopRetargetingTransport(endpoint, inner=httpx2.MockTransport(record))
    client = httpx2.AsyncClient(transport=transport)

    await client.post("http://placeholder/ignored")

    # The desktop restarts: new ephemeral port, new token.
    assert endpoint.set(url="http://127.0.0.1:50000/mcp", token="tok-2") is True

    await client.post("http://placeholder/ignored")

    assert seen[0] == ("http://127.0.0.1:49231/mcp", "Bearer tok-1", "127.0.0.1:49231")
    assert seen[1] == ("http://127.0.0.1:50000/mcp", "Bearer tok-2", "127.0.0.1:50000")
    await client.aclose()


@pytest.mark.asyncio
async def test_request_fails_cleanly_when_the_desktop_detaches() -> None:
    endpoint = DesktopMcpEndpoint(connection=None)
    transport = DesktopRetargetingTransport(
        endpoint, inner=httpx2.MockTransport(lambda r: httpx2.Response(200))
    )
    client = httpx2.AsyncClient(transport=transport)

    with pytest.raises(httpx2.ConnectError):
        await client.post("http://placeholder/ignored")

    await client.aclose()


async def test_only_the_routing_context_is_baked_into_the_transport() -> None:
    endpoint = DesktopMcpEndpoint(
        DesktopMcpConnection(url="http://127.0.0.1:49231/mcp", token="tok-1")
    )

    server = build_desktop_toolset(endpoint, workspace_id="ws-1", chat_id="chat-1")

    assert server.id == DESKTOP_MCP_SERVER_ID
    transport = server.client.transport
    # Context (fixed for a chat) rides the transport; the token does NOT — it
    # is injected per request, so it can never go stale.
    assert transport.headers == {"X-Cairnly-Workspace-Id": "ws-1", "X-Cairnly-Chat-Id": "chat-1"}
    assert "authorization" not in {k.lower() for k in transport.headers}
    # Every session's client retargets per request.
    client = transport.httpx_client_factory(headers=transport.headers)
    try:
        assert isinstance(client._transport, DesktopRetargetingTransport)
        assert "authorization" not in client.headers
    finally:
        await client.aclose()


# ── Per-chat connections ────────────────────────────────────────────────────


class FakeTransport:
    """Refcounted async-context double mirroring pydantic-ai's MCPServer."""

    def __init__(self, headers: dict[str, str]) -> None:
        self.headers = headers
        self.id = DESKTOP_MCP_SERVER_ID
        self.running_count = 0
        self.transport_inits = 0
        self.fail_enters = 0
        # A transport error ends a FastMCP session; ``alive = False`` is that.
        self.alive = True
        self.client = SimpleNamespace(is_connected=lambda: self.alive)
        # Calls to tools the model does not see (`MCPToolset.direct_call_tool`).
        self.direct_calls: list[tuple[str, dict[str, Any], dict[str, Any] | None]] = []
        self.direct_result: Any = None

    async def direct_call_tool(
        self, name: str, args: dict[str, Any], *, metadata: dict[str, Any] | None = None
    ) -> Any:
        self.direct_calls.append((name, args, metadata))
        return self.direct_result

    async def __aenter__(self) -> FakeTransport:
        if self.fail_enters > 0:
            self.fail_enters -= 1
            raise RuntimeError("desktop unreachable")
        if self.running_count == 0:
            self.transport_inits += 1
        self.running_count += 1
        return self

    async def __aexit__(self, *args: object) -> None:
        self.running_count -= 1


_CONNECTION = DesktopMcpConnection(url="http://127.0.0.1:49231/mcp", token="tok-1")


def _host(
    monkeypatch: pytest.MonkeyPatch,
    *,
    connection: DesktopMcpConnection | None = _CONNECTION,
    fail_enters: int = 0,
) -> tuple[DesktopMcpHost, list[FakeTransport]]:
    built: list[FakeTransport] = []

    def fake_build(
        endpoint: DesktopMcpEndpoint, *, workspace_id: Any, chat_id: Any
    ) -> Any:
        headers = {}
        if workspace_id:
            headers["X-Cairnly-Workspace-Id"] = workspace_id
        if chat_id:
            headers["X-Cairnly-Chat-Id"] = chat_id
        transport = FakeTransport(headers)
        transport.fail_enters = fail_enters
        built.append(transport)
        return transport

    monkeypatch.setattr(desktop_module, "build_desktop_toolset", fake_build)
    host = DesktopMcpHost(endpoint=DesktopMcpEndpoint(connection))
    return host, built


@pytest.mark.asyncio
async def test_a_desktop_restart_does_not_reconnect_the_chat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The whole point: rotation is absorbed by the live connection, so the chat
    # neither reconnects nor rebuilds. (Contrast the defaults pool, where a
    # rotated token forces a fresh transport.)
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")

    first = await chat.acquire(workspace_id="ws-1")
    changed = host.set_connection(url="http://127.0.0.1:50000/mcp", token="tok-2")
    second = await chat.acquire(workspace_id="ws-1")

    assert changed is True
    assert len(built) == 1  # NOT rebuilt
    assert built[0].transport_inits == 1
    assert first is not None and second is not None
    assert first.toolset is second.toolset
    await chat.close()


@pytest.mark.asyncio
async def test_a_chat_reuses_one_held_connection_across_builds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")

    first = await chat.acquire(workspace_id="ws-1")
    second = await chat.acquire(workspace_id="ws-1")

    assert len(built) == 1
    assert first is not None and second is not None
    assert first.toolset is second.toolset
    assert first.toolset.session is built[0]
    assert first.server_id == DESKTOP_MCP_SERVER_ID
    # Held entered between runs, so runs reuse the session and tool list.
    assert built[0].running_count == 1

    await chat.close()
    assert built[0].running_count == 0


@pytest.mark.asyncio
async def test_distinct_chats_get_distinct_connections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The desktop routes by the context headers, which are baked into the
    # transport — so two chats cannot share one.
    host, built = _host(monkeypatch)
    chat_1, chat_2 = host.for_chat("chat-1"), host.for_chat("chat-2")

    a = await chat_1.acquire(workspace_id="ws-1")
    b = await chat_2.acquire(workspace_id="ws-1")

    assert len(built) == 2
    assert a is not None and b is not None
    assert a.toolset is not b.toolset
    assert a.toolset.session.headers["X-Cairnly-Chat-Id"] == "chat-1"
    assert b.toolset.session.headers["X-Cairnly-Chat-Id"] == "chat-2"

    # Closing one chat releases only its own connection.
    await chat_1.close()
    assert built[0].running_count == 0
    assert built[1].running_count == 1
    await chat_2.close()


@pytest.mark.asyncio
async def test_a_workspace_change_reconnects_with_the_new_routing_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")

    first = await chat.acquire(workspace_id="ws-1")
    moved = await chat.acquire(workspace_id="ws-2")

    assert first is not None and moved is not None
    assert moved.toolset.session is built[1]
    assert built[1].headers["X-Cairnly-Workspace-Id"] == "ws-2"
    assert built[0].running_count == 0
    await chat.close()


@pytest.mark.asyncio
async def test_a_dead_session_is_replaced_when_the_next_run_starts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # pydantic-ai never restarts a held session, so before this every call
    # after the desktop host dropped one failed until the chat agent closed.
    # The agent keeps its toolset; the session behind it is replaced.
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")
    acquired = await chat.acquire(workspace_id="ws-1")
    assert acquired is not None
    toolset = acquired.toolset

    built[0].alive = False
    async with toolset:
        assert toolset.session is built[1]
        assert built[1].running_count == 2  # held, plus this run

    assert built[0].running_count == 0
    assert built[1].running_count == 1
    assert built[1].headers == built[0].headers
    await chat.close()
    assert built[1].running_count == 0


@pytest.mark.asyncio
async def test_a_failed_replacement_keeps_the_run_going_and_backs_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")
    acquired = await chat.acquire(workspace_id="ws-1")
    assert acquired is not None
    toolset = acquired.toolset
    built[0].alive = False

    desktop_down = True

    def build(endpoint: DesktopMcpEndpoint, *, workspace_id: Any, chat_id: Any) -> Any:
        transport = FakeTransport({})
        transport.fail_enters = 1 if desktop_down else 0
        built.append(transport)
        return transport

    monkeypatch.setattr(desktop_module, "build_desktop_toolset", build)
    # The run still starts: on the dead session, whose calls fail.
    async with toolset:
        assert toolset.session is built[0]
    assert len(built) == 2 and built[1].running_count == 0

    # Within the backoff, a run start does not dial again.
    async with toolset:
        pass
    assert len(built) == 2

    desktop_down = False
    chat._replace_after = 0.0  # the backoff elapsed
    async with toolset:
        assert toolset.session is built[2]
    assert built[0].running_count == 0
    await chat.close()


@pytest.mark.asyncio
async def test_a_session_is_never_replaced_under_a_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")
    acquired = await chat.acquire(workspace_id="ws-1")
    assert acquired is not None
    toolset = acquired.toolset

    async with toolset:
        built[0].alive = False
        async with toolset:  # a sub-agent entering mid-run
            assert len(built) == 1
        assert built[0].running_count == 2
    assert built[0].running_count == 1

    async with toolset:  # the next run replaces it
        assert toolset.session is built[1]
    await chat.close()


@pytest.mark.asyncio
async def test_unreachable_desktop_omits_the_toolset_and_retries_next_build(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A dead desktop must degrade to "no browser tools", never fail the chat
    # build.
    host, built = _host(monkeypatch, fail_enters=1)
    chat = host.for_chat("chat-1")

    assert await chat.acquire(workspace_id="ws-1") is None
    assert built[0].running_count == 0

    monkeypatch.setattr(
        desktop_module,
        "build_desktop_toolset",
        lambda endpoint, *, workspace_id, chat_id: FakeTransport({}),
    )
    assert await chat.acquire(workspace_id="ws-1") is not None
    await chat.close()


@pytest.mark.asyncio
async def test_no_desktop_attached_yields_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch, connection=None)

    assert host.configured is False
    assert await host.for_chat("chat-1").acquire(workspace_id="ws-1") is None
    assert built == []


@pytest.mark.asyncio
async def test_a_closed_host_hands_out_no_new_connections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host, built = _host(monkeypatch)
    await host.close()

    assert await host.for_chat("chat-1").acquire(workspace_id="ws-1") is None
    assert built == []


@pytest.mark.asyncio
async def test_a_cancelled_connect_holds_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    host, built = _host(monkeypatch)
    entered = asyncio.Event()

    async def hang(self: FakeTransport) -> FakeTransport:
        entered.set()
        await asyncio.Event().wait()
        return self

    monkeypatch.setattr(FakeTransport, "__aenter__", hang)
    chat = host.for_chat("chat-1")
    task = asyncio.ensure_future(chat.acquire(workspace_id="ws-1"))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert built[0].running_count == 0
    await chat.close()  # nothing to release


@pytest.mark.asyncio
async def test_closing_the_chat_runtime_releases_its_desktop_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # ChatAgent.close() routes through ChatRuntimeBuilder.close(): without it a
    # transport would stay open for every chat ever opened.
    from local_runtime.chat.runtime_builder import ChatRuntimeBuilder

    host, built = _host(monkeypatch)
    builder = ChatRuntimeBuilder(
        chat_id="chat-1",
        services=ChatServices(
            chat_store=None,
            chat_service=None,
            workspace_store=None,
            workspace_registry=None,
            message_store=None,
            chat_meta_store=None,
            auth=None,
            settings=None,
            gateway_url="",
            session_factory=None,
            desktop_mcp=host,
        ),
    )
    assert builder._desktop_toolset is not None
    acquired = await builder._desktop_toolset.acquire(workspace_id="ws-1")
    assert acquired is not None and acquired.toolset.session.headers["X-Cairnly-Chat-Id"] == "chat-1"

    await builder.close()

    assert built[0].running_count == 0


# ── Hidden tools through the chat's toolset ─────────────────────────────────


@pytest.mark.asyncio
async def test_view_artifact_renders_through_the_chat_toolset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The artifact renderer holds the chat's toolset, as the agent does, not
    # the session behind it. Without the pass-through every view_artifact
    # failed: "'DesktopSessionToolset' object has no attribute 'direct_call_tool'".
    from local_runtime.harness.capabilities.artifact.render import (
        DESKTOP_ARTIFACT_RENDER_TOOL,
        DesktopArtifactRenderer,
    )

    host, built = _host(monkeypatch)
    chat = host.for_chat("chat-1")
    acquired = await chat.acquire(workspace_id="ws-1")
    assert acquired is not None
    toolset = acquired.toolset
    renderer = DesktopArtifactRenderer(toolset)
    report = {"issues": []}

    built[0].direct_result = report
    async with toolset:  # view_artifact runs inside the agent's run
        render = await renderer.render(
            kind="html", title="A", content="x", slide=None, width=None, image=False, outline=False
        )
    assert render.report == report
    assert built[0].direct_calls == [
        (
            DESKTOP_ARTIFACT_RENDER_TOOL,
            {"kind": "html", "title": "A", "content": "x", "image": False, "outline": False},
            None,
        )
    ]

    # A session that died is replaced when the next run starts; the render
    # goes to the replacement.
    built[0].alive = False
    async with toolset:
        built[1].direct_result = report
        await renderer.render(
            kind="html", title="A", content="x", slide=None, width=None, image=False, outline=False
        )
    assert len(built[1].direct_calls) == 1 and len(built[0].direct_calls) == 1
    await chat.close()


@pytest.mark.asyncio
async def test_a_render_without_a_desktop_session_says_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.harness.capabilities.artifact.render import (
        ArtifactRenderError,
        DesktopArtifactRenderer,
    )

    host, _built = _host(monkeypatch)
    chat = host.for_chat("chat-1")
    acquired = await chat.acquire(workspace_id="ws-1")
    assert acquired is not None
    await chat.close()  # the session is gone; the agent still holds the toolset

    with pytest.raises(ArtifactRenderError, match="not connected"):
        await DesktopArtifactRenderer(acquired.toolset).render(
            kind="html", title="A", content="x", slide=None, width=None, image=False, outline=False
        )
