"""Qoder chats through the runtime and its Agent SDK, installed as Cairnly installs it.

Qoder's own SDK cannot live in this repository, so a stand-in with its API
(``fixtures/qoder_sdk``, over Anthropic's SDK) is packed as Qoder's source
distribution and installed through Cairnly's installer, and the stand-in
``claude`` CLI plays ``qodercli``.
"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace

import httpx2
import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.acp.library import AgentSetting
from local_runtime.acp.native import NativeLocation
from local_runtime.acp.native.qoder import sdk
from local_runtime.acp.native.qoder.adapter import QoderAdapter
from local_runtime.acp.native.qoder.chat import CairnlyToolsServer
from local_runtime.acp.toolkit import ToolOutcome, ToolSpec
from local_runtime.network import http as network
from local_runtime.schemas.common import ComposerPreferences
from mcp import types
from tests.acp.test_chat_flow import reply, run
from tests.acp.test_claude_native import committed, run_answering

FIXTURES = Path(__file__).parent / "fixtures"
SHIM = FIXTURES / "qoder_sdk" / "qoder_agent_sdk"
INDEX = "https://index.test/simple/"

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="the stand-in CLI is a shell script"
)


def sdist() -> bytes:
    """The stand-in packed as Qoder's source distribution is laid out."""
    buffer = io.BytesIO()
    root = f"qoder_agent_sdk-{sdk.VERSION}"
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for path in SHIM.glob("*.py"):
            tar.add(path, f"{root}/src/qoder_agent_sdk/{path.name}")
        tar.add(FIXTURES / "claude_cli.py", f"{root}/tests/test_ignored.py")
    return buffer.getvalue()


def index(archive: bytes, *, listed: bool = True):
    def serve(request: httpx2.Request) -> httpx2.Response:
        if request.url.path.endswith("/qoder-agent-sdk/"):
            link = f"../../packages/ab/{sdk.SDIST}#sha256=x" if listed else "nothing.tar.gz"
            return httpx2.Response(200, text=f'<a href="{link}">{sdk.SDIST}</a>')
        if request.url.path.endswith(sdk.SDIST):
            return httpx2.Response(200, content=archive)
        return httpx2.Response(404)

    return serve


@pytest.fixture
async def serve_index(monkeypatch):
    """Answer the runtime's outbound requests with a handler, as the network tests do."""
    transports = []

    def serve(handler) -> None:
        transport = network.RuntimeTransport(
            build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        )
        transports.append(transport)
        monkeypatch.setattr(network, "runtime_transport", lambda: transport)

    yield serve
    for transport in transports:
        await transport.shutdown()


@pytest.fixture
def archive(monkeypatch):
    packed = sdist()
    monkeypatch.setattr(sdk, "SDIST_SHA256", hashlib.sha256(packed).hexdigest())
    monkeypatch.setattr(sdk, "indexes", lambda: [INDEX])
    return packed


@pytest.fixture
async def qoder(world, monkeypatch, tmp_path, archive, serve_index):
    manager, _, workspace_id = world
    cli = tmp_path / "qodercli"
    cli.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{FIXTURES / "claude_cli.py"}" "$@"\n')
    cli.chmod(0o755)
    monkeypatch.setenv("CLAUDE_FAKE_HOME", str(tmp_path / "qoder-home"))
    config = AcpHarnessConfig(name="Qoder Agent", command=str(cli), inherit_all_env=True)
    monkeypatch.setattr(QoderAdapter, "locate", lambda self: NativeLocation(config=config))
    adapter = manager.harnesses.native["qoder-sdk"]
    adapter.data_dir = tmp_path / "data"
    serve_index(index(archive))
    await sdk.install(adapter.data_dir)
    manager.harnesses.library.put("qoder-sdk", AgentSetting(source="native", enabled=True))

    async def create_qoder(**preferences):
        return await manager.chat_repository.create_chat(
            workspace_id=workspace_id,
            composer_preferences=ComposerPreferences(harness_id="qoder-sdk", **preferences),
            user_id="user1",
        )

    return manager, create_qoder


@pytest.mark.asyncio
async def test_the_sdk_is_fetched_checked_and_unpacked_without_anything_else(
    archive, tmp_path, serve_index
):
    serve_index(index(archive, listed=False))
    with pytest.raises(sdk.QoderSdkUnavailable, match="does not list"):
        await sdk.install(tmp_path)
    serve_index(index(archive + b"tampered"))
    with pytest.raises(sdk.QoderSdkUnavailable, match="pinned hash"):
        await sdk.install(tmp_path)
    assert not sdk.installed(tmp_path)
    serve_index(index(archive))
    target = await sdk.install(tmp_path)
    assert sorted(path.name for path in target.iterdir()) == ["qoder_agent_sdk"]
    assert sorted(path.name for path in (target / "qoder_agent_sdk").iterdir()) == [
        "__init__.py",
        "auth.py",
    ]
    # Installed once: nothing is fetched again.
    serve_index(lambda _: httpx2.Response(500))
    assert await sdk.install(tmp_path)


@pytest.mark.asyncio
async def test_cairnlys_tools_answer_as_qoders_query_layer_calls_them():
    calls = []

    async def call(name, arguments):
        calls.append((name, arguments))
        return ToolOutcome(
            content=[
                types.TextContent(type="text", text="done"),
                types.ImageContent(type="image", data="aGk=", mime_type="image/png"),
            ],
            is_error=True,
        )

    spec = ToolSpec(name="ls", description="Lists", input_schema={"type": "object"})
    server = CairnlyToolsServer(SimpleNamespace(call=call), [spec])  # type: ignore[arg-type]
    listed = await server.request_handlers[types.ListToolsRequest](
        types.ListToolsRequest(method="tools/list")
    )
    assert [(tool.name, tool.inputSchema) for tool in listed.root.tools] == [
        ("ls", {"type": "object"})
    ]
    result = await server.request_handlers[types.CallToolRequest](
        types.CallToolRequest(
            method="tools/call", params=types.CallToolRequestParams(name="ls", arguments={"a": 1})
        )
    )
    assert calls == [("ls", {"a": 1})] and result.root.isError
    assert [(item.type, getattr(item, "mimeType", None)) for item in result.root.content] == [
        ("text", None),
        ("image", "image/png"),
    ]


@pytest.mark.asyncio
async def test_a_qoder_turn_streams_with_its_guidance_tools_and_context(qoder):
    manager, create = qoder
    chat = await create()
    events = await run(manager, chat.chat_id, "hello")
    assert reply(events) == "Hi from Claude"
    # Qoder reports the context in use as a share of the model's window.
    usage = [event for event in events if event["type"] == "context_usage"][-1]
    assert usage["context_tokens_estimate"] == 20000 and usage["context_window"] == 200000
    report = json.loads(reply(await run(manager, chat.chat_id, "settings")))
    assert report["appended"] is True and report["cairnly_server"] is True
    assert report["model"] == "default" and report["mode"] == "auto"
    events = await run(manager, chat.chat_id, "tool list_skills {}")
    result = next(event for event in events if event["type"] == "tool_result")
    assert result["name"] == "list_skills" and reply(events).endswith(result["output"])


@pytest.mark.asyncio
async def test_qoders_commands_go_through_cairnlys_approval(qoder):
    manager, create = qoder
    chat = await create()
    asked, events = await run_answering(
        manager,
        chat.chat_id,
        "bash npm test",
        lambda call: {"decisions": {call["tool_call_id"]: {"approved": False}}},
    )
    card = next(event for event in events if event["type"] == "tool_call")
    assert card["name"] == "execute" and asked[0]["tool_call_id"] == card["call_id"]
    assert reply(events) == "decision: deny"


@pytest.mark.asyncio
async def test_editing_or_retrying_rewinds_the_qoder_session(qoder):
    manager, create = qoder
    chat = await create()
    await run(manager, chat.chat_id, "alpha")
    first = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    beta = committed(await run(manager, chat.chat_id, "beta"))
    edited = await run(manager, chat.chat_id, "history", mode="edit", parent_message_id=beta)
    assert json.loads(reply(edited)) == ["alpha"]
    retried = await run(
        manager, chat.chat_id, "", mode="regenerate", parent_message_id=committed(edited)
    )
    assert json.loads(reply(retried)) == ["alpha"]
    # Rewound in place: the chat keeps its Qoder session.
    later = (await manager.chat_repository.get_chat(chat.chat_id)).metadata["acp_sessions"]
    assert later["qoder-sdk"]["session_id"] == first["qoder-sdk"]["session_id"]


@pytest.mark.asyncio
async def test_settings_reports_qoders_account_usage_and_models(qoder, monkeypatch, tmp_path):
    manager, _ = qoder
    ready = await manager.harnesses.check("qoder-sdk", cwd=tmp_path)
    assert ready.ready and ready.agent_name == "Qoder Agent (Max)"
    assert ready.agent_version and ready.agent_version.startswith("9.9.9")
    assert [(limit.name, limit.used_percent) for limit in ready.usage] == [("Credits", 9.0)]
    choice = next(c for c in manager.harnesses.list() if c.id == "qoder-sdk")
    assert choice.history_modes == ["compact", "edit", "regenerate"]
    monkeypatch.setenv("CLAUDE_FAKE_SIGNED_OUT", "1")
    signed_out = await manager.harnesses.check("qoder-sdk", cwd=tmp_path)
    assert not signed_out.ready and signed_out.needs_sign_in
    assert signed_out.auth_methods[0].command.endswith(" login")


@pytest.mark.asyncio
async def test_a_thinking_models_effort_goes_with_each_qoder_request(qoder, tmp_path):
    manager, create = qoder
    options = await manager.harnesses.probe_options("qoder-sdk", cwd=tmp_path)
    effort = next(option for option in options if option.id == "effort")
    # The efforts the model's catalog entry lists, least first, its default picked.
    assert [choice.value for choice in effort.choices] == ["low", "high", "max"]
    assert effort.current_value == "high"
    # Named as T3 Code names them, under its "Reasoning" header, the default marked.
    assert effort.name == "Reasoning"
    assert [(c.name, c.is_default) for c in effort.choices] == [
        ("Low", False),
        ("High", True),
        ("Max", False),
    ]
    policies = sys.modules["qoder_agent_sdk"].POLICIES
    policies.clear()
    chat = await create(harness_options={"model": "default", "effort": "max"})
    await run(manager, chat.chat_id, "hello")
    assert policies == [{"parameters": {"reasoningEffort": "max"}}]
    # A model that does not think offers no effort and sends none.
    haiku = await create(harness_options={"model": "haiku"})
    await run(manager, haiku.chat_id, "hello")
    assert policies[-1] is None


@pytest.mark.asyncio
async def test_a_binary_named_in_settings_replaces_the_one_each_native_agent_finds(
    world, monkeypatch, tmp_path
):
    manager, _, _ = world
    harnesses = manager.harnesses
    binary = tmp_path / "my-agent"
    binary.write_text("#!/bin/sh\n")
    binary.chmod(0o755)
    for identifier in harnesses.native:
        harnesses.library.put(
            identifier, AgentSetting(source="native", enabled=True, command=str(binary))
        )
        monkeypatch.setattr(
            type(harnesses.native[identifier]),
            "locate",
            lambda self: NativeLocation(config=None, reason="not on this machine"),
        )
        entry = next(entry for entry in harnesses.entries() if entry.id == identifier)
        assert entry.status == "ready" and entry.command_override == str(binary)
        assert harnesses.native_config(identifier, cwd=tmp_path).command == str(binary)
        # A path that cannot run says so, rather than falling back to another CLI.
        harnesses.library.put(
            identifier, AgentSetting(source="native", enabled=True, command="/no/such/agent")
        )
        entry = next(entry for entry in harnesses.entries() if entry.id == identifier)
        assert entry.status == "not_found" and "/no/such/agent" in (entry.reason or "")
        # Cleared, the agent is looked for as before.
        harnesses.library.put(identifier, AgentSetting(source="native", enabled=True))
        entry = next(entry for entry in harnesses.entries() if entry.id == identifier)
        assert entry.reason == "not on this machine" and entry.command_override is None


@pytest.mark.asyncio
async def test_a_message_steered_into_a_running_turn_reaches_qoder(qoder):
    from tests.acp.test_claude_native import run_steering

    manager, create = qoder
    chat = await create()
    events = await run_steering(manager, chat.chat_id, "wait", "waiting", "hurry up")
    assert reply(events).endswith("steered: hurry up")
    assert await manager.steering_queue.rows(chat.chat_id) == []
