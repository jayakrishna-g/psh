"""Harness integration tests — mode gating, deps wiring."""

from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness.capabilities.registry import get_harness_capability
from local_runtime.harness.capabilities.todo.provider import TodoCapabilityContext
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from local_runtime.harness.context_tokens import count_runtime_context_tokens
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.execute_policy import normalize_workspace_root
from local_runtime.harness.factory import (
    build_backend,
    build_capabilities,
    resolve_mode,
)
from local_runtime.mcp.defaults import (
    MR_HUB_SERVER_ID,
    RuntimeDefaultMCPServer,
    authenticated_zod_user_headers_from_user,
    runtime_default_mcp_metadata,
)
from local_runtime.mcp.desktop import (
    DESKTOP_MCP_SERVER_ID,
    DESKTOP_MCP_TOKEN_ENV,
    DESKTOP_MCP_URL_ENV,
    DesktopMcpConnection,
    DesktopMcpEndpoint,
    build_desktop_toolset,
    cancel_url,
    desktop_context_headers,
)
from pydantic_ai import Agent
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import ModelRequest, SystemPromptPart, UserPromptPart
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.toolsets import FilteredToolset, FunctionToolset
from pydantic_ai.usage import RunUsage
from pydantic_ai_summarization import ContextManagerCapability


def _decode_base64_header(value: str) -> str:
    return base64.b64decode(value).decode("utf-8")


def _make_agent(mode: str, tmp_path: Path):
    """Build an Agent exactly the way RuntimeAgent does, minus the real LLM."""
    backend = build_backend(tmp_path)
    deps = HarnessDeps(backend=backend)
    capabilities, _permissions = build_capabilities(
        mode,
        todo_context=TodoCapabilityContext(storage=ChatTodoStorage()),
    )
    agent = Agent(
        TestModel(),
        capabilities=capabilities,
        deps_type=HarnessDeps,
    )
    return agent, deps


# ── Mode resolution ──────────────────────────────────────────────────────────


def test_resolve_mode_defaults_to_edit() -> None:
    assert resolve_mode(None) == "edit"
    assert resolve_mode("") == "edit"
    assert resolve_mode("nonsense") == "edit"


def test_resolve_mode_accepts_known_values() -> None:
    assert resolve_mode("edit") == "edit"
    assert resolve_mode("plan") == "plan"
    assert resolve_mode("dangerous-edit") == "dangerous-edit"


# ── Capability assembly ─────────────────────────────────────────────────────


def test_build_capabilities_includes_core_and_web() -> None:
    caps, _ = build_capabilities("edit")
    names = {type(c).__name__ for c in caps}
    assert names == {
        "HarnessConsoleCapability",
        "TimeCapability",
        "RuntimeTodoCapability",
        "RuntimeWebFetchCapability",
        "WebSearch",
        "MemoryCapability",
        "PlanCapability",
        "PersonalizationCapability",
        "RequestUsageEventCapability",
        "ToolRetryFloorCapability",
        "ToolErrorShield",
        "ImageCapability",
    }


def test_core_capability_providers_are_registered() -> None:
    assert get_harness_capability("todo").name == "todo"
    assert get_harness_capability("memory").name == "memory"
    assert get_harness_capability("plan").name == "plan"


def test_runtime_default_mcp_registry_serializes_metadata() -> None:
    # MR Hub is the one runtime default MCP server.
    metadata = runtime_default_mcp_metadata(authenticated_zod_user_id="user-1")
    assert [item["server_id"] for item in metadata] == [MR_HUB_SERVER_ID]


def test_runtime_default_mcp_is_omitted_without_authenticated_user() -> None:
    caps, _ = build_capabilities("edit")
    names = {type(c).__name__ for c in caps}

    assert "RuntimeDefaultMCPCapability" not in names


def test_authenticated_zod_user_headers_include_identity_fields() -> None:
    headers = authenticated_zod_user_headers_from_user(
        {
            "id": " 6f53d8b9 ",
            "email": " alex@example.com ",
            "name": " Alex Example ",
        }
    )

    assert headers == {
        "X-User-Id": "6f53d8b9",
        "X-User-Email-Base64": "YWxleEBleGFtcGxlLmNvbQ==",
        "X-User-Name-Base64": "QWxleCBFeGFtcGxl",
    }
    assert "X-User-Email" not in headers
    assert "X-User-Name" not in headers
    assert authenticated_zod_user_headers_from_user(
        {"email": "alex@example.com", "name": "Alex Example"}
    ) is None


def test_authenticated_zod_user_headers_base64_encode_unicode_identity_fields() -> None:
    headers = authenticated_zod_user_headers_from_user(
        {
            "id": "ou_user_1",
            "email": " 用户@例子.公司 ",
            "name": " 张三丰 ",
        }
    )

    assert headers is not None
    assert headers["X-User-Id"] == "ou_user_1"
    assert _decode_base64_header(headers["X-User-Email-Base64"]) == "用户@例子.公司"
    assert _decode_base64_header(headers["X-User-Name-Base64"]) == "张三丰"
    httpx.Request("GET", "https://example.test", headers=headers)


def test_authenticated_zod_user_headers_omit_blank_optional_identity_fields() -> None:
    headers = authenticated_zod_user_headers_from_user(
        {
            "id": "ou_user_1",
            "email": " ",
            "name": "",
            "display_name": " ",
            "username": None,
        }
    )

    assert headers == {"X-User-Id": "ou_user_1"}


def _server_headers(toolset: Any) -> dict[str, str]:
    """Headers a default server sends.

    The static headers ride on the FastMCP transport, which hands them to a
    fresh client per session on the process transport.
    """
    return dict(toolset.client.transport.headers or {})

def test_runtime_default_mcp_forwards_authenticated_zod_user_header() -> None:
    server = RuntimeDefaultMCPServer(
        server_id="identity_runtime_mcp",
        display_name="Identity Runtime MCP",
        description="A runtime MCP that forwards Zod identity headers.",
        url="https://identity.test/mcp",
        tool_prefix="identity__",
        send_authenticated_user_headers=True,
    )
    toolset = server.build_toolset(
        authenticated_zod_user={
            "id": "6f53d8b9",
            "email": "alex@example.com",
            "name": "Alex Example",
        },
    )

    assert toolset is not None
    assert _server_headers(toolset) == {
        "X-User-Id": "6f53d8b9",
        "X-User-Email-Base64": "YWxleEBleGFtcGxlLmNvbQ==",
        "X-User-Name-Base64": "QWxleCBFeGFtcGxl",
    }
    assert server.for_agent(toolset).prefix == "identity__"
    assert toolset.client._init_timeout == 30.0


def test_runtime_default_identity_headers_are_opt_in() -> None:
    server = RuntimeDefaultMCPServer(
        server_id="other_runtime_mcp",
        display_name="Other Runtime MCP",
        description="A runtime MCP without identity header forwarding.",
        url="https://example.test/mcp",
        tool_prefix="other__",
    )
    toolset = server.build_toolset(
        authenticated_zod_user={
            "id": "6f53d8b9",
            "email": "alex@example.com",
            "name": "Alex Example",
        },
    )

    assert toolset is not None
    assert _server_headers(toolset) == {}


def test_runtime_default_mcp_can_be_disabled_by_composer_preferences() -> None:
    caps, _ = build_capabilities(
        "edit",
        authenticated_zod_user={"id": "user-1"},
        disabled_runtime_default_mcp_server_ids={MR_HUB_SERVER_ID},
    )
    names = {type(c).__name__ for c in caps}

    # The only runtime default is disabled, so the capability disappears.
    assert "RuntimeDefaultMCPCapability" not in names


def _desktop_caps(caps: list) -> list:
    return [
        capability
        for capability in caps
        if type(capability).__name__ == "RuntimeDefaultMCPCapability"
        and capability.server_id == DESKTOP_MCP_SERVER_ID
    ]


def test_hidden_desktop_mcp_consumes_the_pooled_toolset() -> None:
    # The transport comes from the global pool (acquired async upstream) and is
    # handed to the sync builder as data — the builder never dials the desktop.
    endpoint = DesktopMcpEndpoint(
        DesktopMcpConnection(url="http://127.0.0.1:49231/mcp", token="secret-token")
    )
    toolset = build_desktop_toolset(endpoint, workspace_id="workspace-1", chat_id="chat-1")

    caps, _ = build_capabilities(
        "edit",
        workspace_id="workspace-1",
        chat_id="chat-1",
        supports_image_input=True,
        desktop_mcp=[(DESKTOP_MCP_SERVER_ID, toolset, None)],
    )

    desktop_caps = _desktop_caps(caps)
    assert len(desktop_caps) == 1
    # Behind the filter that hides the tools only the runtime calls.
    filtered = desktop_caps[0].get_toolset()
    assert isinstance(filtered, FilteredToolset) and filtered.wrapped is toolset


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("supports_image_input", "expected_tools"),
    [
        (False, {"browser_snapshot"}),
        (True, {"browser_screenshot", "browser_snapshot"}),
    ],
)
async def test_hidden_desktop_mcp_gates_screenshot_by_image_support_and_hides_artifact_render(
    tmp_path: Path,
    supports_image_input: bool,
    expected_tools: set[str],
) -> None:
    toolset = FunctionToolset(id=DESKTOP_MCP_SERVER_ID)

    @toolset.tool_plain
    def browser_screenshot(browser_id: str) -> str:
        return browser_id

    @toolset.tool_plain
    def browser_snapshot(browser_id: str) -> str:
        return browser_id

    # The runtime's view_artifact calls this; the model never sees it.
    @toolset.tool_plain
    def artifact_render(kind: str, content: str) -> str:
        return kind

    caps, _ = build_capabilities(
        "edit",
        workspace_id="workspace-1",
        chat_id="chat-1",
        supports_image_input=supports_image_input,
        desktop_mcp=[(DESKTOP_MCP_SERVER_ID, toolset, None)],
    )

    desktop_caps = _desktop_caps(caps)
    assert len(desktop_caps) == 1
    filtered = desktop_caps[0].get_toolset()
    assert filtered is not None
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
    )

    assert set(await filtered.get_tools(ctx)) == expected_tools


def test_hidden_desktop_mcp_omitted_when_no_desktop_is_attached(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Even with the environment set, the builder adds nothing on its own: only a
    # pooled acquisition can produce the toolset, so a runtime with no desktop
    # (or an unreachable one) simply has no browser tools.
    monkeypatch.setenv(DESKTOP_MCP_URL_ENV, "http://127.0.0.1:49231/mcp")
    monkeypatch.setenv(DESKTOP_MCP_TOKEN_ENV, "secret-token")

    caps, _ = build_capabilities("edit", workspace_id="workspace-1", chat_id="chat-1")

    assert _desktop_caps(caps) == []


def test_hidden_desktop_mcp_bakes_only_the_chat_context() -> None:
    # The routing context is fixed for a chat, so it is baked. The endpoint and
    # token are NOT — they rotate every desktop launch and are resolved per
    # request instead (see tests/mcp/test_desktop_host.py).
    endpoint = DesktopMcpEndpoint(
        DesktopMcpConnection(url="http://127.0.0.1:49231/mcp", token="secret-token")
    )

    toolset = build_desktop_toolset(endpoint, workspace_id="workspace-1", chat_id="chat-1")

    assert toolset.id == DESKTOP_MCP_SERVER_ID
    headers = toolset.client.transport.headers
    assert headers["X-Zod-Workspace-Id"] == "workspace-1"
    assert headers["X-Zod-Chat-Id"] == "chat-1"
    assert "authorization" not in {key.lower() for key in headers}


def test_hidden_desktop_mcp_cancel_url_and_context_headers() -> None:
    assert cancel_url("http://127.0.0.1:49231/mcp") == "http://127.0.0.1:49231/mcp/cancel"
    assert cancel_url("http://127.0.0.1:49231/mcp/") == "http://127.0.0.1:49231/mcp/cancel"
    assert desktop_context_headers(
        workspace_id="workspace-1",
        chat_id="chat-1",
    ) == {
        "X-Zod-Workspace-Id": "workspace-1",
        "X-Zod-Chat-Id": "chat-1",
    }


def test_web_fetch_and_search_in_every_mode() -> None:
    for mode in ("edit", "plan", "dangerous-edit"):
        caps, _ = build_capabilities(mode)
        names = {type(c).__name__ for c in caps}
        assert "RuntimeWebFetchCapability" in names, f"web_fetch missing in {mode}"
        assert "WebSearch" in names, f"WebSearch missing in {mode}"


def test_subagent_and_context_manager_added_when_model_supplied() -> None:
    # Use a concrete ``TestModel`` instance to avoid the OpenAI provider
    # constructing its SDK client (no API key available in tests).
    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=1000,
        llm_id="llm-x",
    )
    names = [type(c).__name__ for c in caps]
    assert "RuntimeSubAgentCapability" in names
    assert any(isinstance(c, ContextManagerCapability) for c in caps)
    assert "ContextUsageEventCapability" not in names
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    assert context_cap.max_tokens == 1000
    assert context_cap.compress_threshold == 0.85
    assert context_cap.token_counter is count_runtime_context_tokens
    assert context_cap.on_usage_update is not None
    # The shield is the only capability that turns tool errors into results,
    # so every tool error reaches it wherever it sits in the stack.
    assert names.count("ToolErrorShield") == 1
    handlers = [
        type(c).__name__ for c in caps
        if type(c).on_tool_execute_error is not AbstractCapability.on_tool_execute_error
    ]
    assert handlers == ["ToolErrorShield"]


def test_the_chat_and_its_subagents_compact_at_the_configured_threshold() -> None:
    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=1000,
        llm_id="llm-x",
        compact_threshold=0.6,
    )
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    assert context_cap.compress_threshold == 0.6
    subagents = next(c for c in caps if type(c).__name__ == "RuntimeSubAgentCapability").subagents
    assert subagents
    for config in subagents:
        thresholds = [
            c.compress_threshold
            for c in config["agent_kwargs"]["capabilities"]
            if isinstance(c, ContextManagerCapability)
        ]
        assert thresholds == [0.6], config["name"]


def test_subagent_and_context_manager_absent_without_model() -> None:
    caps, _ = build_capabilities("edit")
    names = {type(c).__name__ for c in caps}
    assert "RuntimeSubAgentCapability" not in names
    assert "ContextManagerCapability" not in names


@pytest.mark.asyncio
async def test_context_manager_usage_callback_emits_active_context_count() -> None:
    events: list[dict] = []

    async def emit(payload: dict) -> None:
        events.append(payload)

    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=1000,
        llm_id="llm-x",
    )
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    assert context_cap.on_usage_update is not None

    # context_usage events now publish into the per-turn ChatStream; bind one and
    # forward its payloads to the legacy single-arg ``emit`` collector.
    stream = ChatStream(chat_id="test", maxsize=64)

    async def _forward(event) -> None:
        await emit(event.to_wire())

    stream.subscribe(_forward, critical=True)
    token = bind_turn_stream(stream)
    try:
        context_cap.on_usage_update(0.5, 500, 1000)
        await asyncio.sleep(0)
    finally:
        reset_turn_stream(token)
        await stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)

    assert events == [
        {
            "type": "context_usage",
            "context_tokens_estimate": 500,
            "context_window": 1000,
            "source": "pydantic_summarization",
            "llm_id": "llm-x",
            "harness_mode": "edit",
            "compact_threshold": 0.85,
            "will_compact": False,
            "context_fraction": 0.5,
        }
    ]


@pytest.mark.asyncio
async def test_context_manager_threshold_delegates_to_durable_handler() -> None:
    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=100,
        llm_id="llm-x",
    )
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    seen: list[dict] = []

    async def handler(cap, messages, tokens_before, reason):
        seen.append(
            {
                "cap": cap,
                "messages": messages,
                "tokens_before": tokens_before,
                "reason": reason,
            }
        )
        return [ModelRequest(parts=[UserPromptPart(content="compacted context")])]

    context_cap.compaction_handler = handler
    request_context = SimpleNamespace(
        messages=[ModelRequest(parts=[UserPromptPart(content="x" * 400)])]
    )

    result = await context_cap.before_model_request(None, request_context)

    assert result.messages[0].parts[0].content == "compacted context"
    assert seen
    assert seen[0]["cap"] is context_cap
    assert seen[0]["tokens_before"] >= 100
    assert seen[0]["reason"] == "capability_pre_request"
    assert context_cap.compression_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("compacts", [True, False])
async def test_context_manager_keeps_only_a_real_compaction_in_run_history(compacts: bool) -> None:
    """Pydantic AI 2 sends the list a hook assigns only to that request, so a
    compaction is written to the run's history too. A failed or skipped one
    hands back the list it was given, and the history stays as it was."""
    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=100,
        llm_id="llm-x",
    )
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    compacted = [ModelRequest(parts=[UserPromptPart(content="compacted context")])]

    async def handler(cap, messages, tokens_before, reason):
        return compacted if compacts else messages

    context_cap.compaction_handler = handler
    earlier = ModelRequest(parts=[UserPromptPart(content="x" * 400)])
    history = [earlier]
    request_only = ModelRequest(parts=[UserPromptPart(content="this request only")])
    ctx = SimpleNamespace(messages=history, deps=SimpleNamespace())
    request_context = SimpleNamespace(messages=[*history, request_only])

    result = await context_cap.before_model_request(ctx, request_context)

    assert ctx.messages is history
    if compacts:
        assert history == compacted
        assert result.messages == compacted
        assert context_cap.compression_count == 1
    else:
        assert history == [earlier]
        assert result.messages[-1] is request_only
        assert context_cap.compression_count == 0


@pytest.mark.asyncio
async def test_context_manager_fallback_uses_structured_compression_result() -> None:
    caps, _ = build_capabilities(
        "edit",
        subagent_model=TestModel(),
        context_window=1000,
        llm_id="llm-x",
    )
    context_cap = next(c for c in caps if isinstance(c, ContextManagerCapability))
    calls: list[tuple[str, object]] = []

    class FakeProcessor:
        async def plan_compression(self, messages, *, force=False):
            calls.append(("plan_force", force))
            return SimpleNamespace(cutoff_index=1)

        async def execute_plan(self, plan, focus):
            calls.append(("focus", focus))
            return SimpleNamespace(
                summarized=True,
                summary="summary text",
                messages=[
                    ModelRequest(
                        parts=[
                            SystemPromptPart(
                                content="Summary of previous conversation:\nsummary text"
                            )
                        ]
                    )
                ],
            )

    before_calls: list[int] = []
    after_calls: list[tuple[bool, str | None]] = []

    context_cap._summarization_processor = FakeProcessor()
    context_cap.on_before_compress = lambda _messages, cutoff: before_calls.append(cutoff)

    def after_compress(_messages, summarized, summary):
        after_calls.append((summarized, summary))
        return "reinjected context"

    context_cap.on_after_compress = after_compress
    context_cap.request_compact(focus="screenshots")
    request_context = SimpleNamespace(
        messages=[ModelRequest(parts=[UserPromptPart(content="short prompt")])]
    )

    result = await context_cap.before_model_request(None, request_context)

    assert calls == [("plan_force", True), ("focus", "screenshots")]
    assert before_calls == [1]
    assert after_calls == [(True, "summary text")]
    assert context_cap.compression_count == 1
    assert result.messages[0].parts[-1].content == "reinjected context"


def test_plan_mode_tags_capability_as_plan() -> None:
    caps, _ = build_capabilities("plan")
    console = next(c for c in caps if type(c).__name__ == "HarnessConsoleCapability")
    assert console.mode == "plan"


def test_edit_mode_tags_capability_as_edit() -> None:
    caps, _ = build_capabilities("edit")
    console = next(c for c in caps if type(c).__name__ == "HarnessConsoleCapability")
    assert console.mode == "edit"


# ── Tool exposure per mode ───────────────────────────────────────────────────


async def _observed_tool_names(mode: str, tmp_path: Path) -> set[str]:
    """Run the Agent once and return the tool names the model saw this turn."""
    backend = build_backend(tmp_path)
    deps = HarnessDeps(backend=backend)
    # Drop WebSearch — ``TestModel`` rejects builtin tools, and it is not the
    # subject of these mode-gating tests.
    raw_caps, _ = build_capabilities(mode)
    capabilities = [
        c
        for c in raw_caps
        if type(c).__name__ != "WebSearch"
    ]

    observed: set[str] = set()

    class _CapturingModel(TestModel):
        def _capture_tools(self, model_request_parameters) -> None:
            for td in model_request_parameters.function_tools or []:
                observed.add(td.name)

        async def request(self, messages, model_settings, model_request_parameters):
            self._capture_tools(model_request_parameters)
            return await super().request(messages, model_settings, model_request_parameters)

        @asynccontextmanager
        async def request_stream(self, messages, model_settings, model_request_parameters, run_context=None):
            self._capture_tools(model_request_parameters)
            async with super().request_stream(
                messages,
                model_settings,
                model_request_parameters,
                run_context,
            ) as stream:
                yield stream

    # Capture the real advertised catalog without executing placeholder tool
    # arguments: these tests cover exposure, not individual tool behavior.
    from pydantic_ai import DeferredToolRequests

    agent = Agent(
        _CapturingModel(call_tools=[]),
        capabilities=capabilities,
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )
    await agent.run("noop", deps=deps)
    return observed


@pytest.mark.asyncio
async def test_plan_mode_hides_write_edit_but_exposes_execute(tmp_path: Path) -> None:
    names = await _observed_tool_names("plan", tmp_path)
    assert {"read", "glob", "grep", "execute"} <= names
    assert "write" not in names
    assert "edit" not in names


@pytest.mark.asyncio
async def test_edit_mode_exposes_full_catalog(tmp_path: Path) -> None:
    names = await _observed_tool_names("edit", tmp_path)
    assert {
        "read",
        "write",
        "edit",
        "glob",
        "grep",
        "execute",
    } <= names


@pytest.mark.asyncio
async def test_todo_tools_present_in_every_mode(tmp_path: Path) -> None:
    for mode in ("edit", "plan", "dangerous-edit"):
        names = await _observed_tool_names(mode, tmp_path)
        assert "write_todos" in names, f"write_todos missing in {mode}"
        assert "read_todos" in names, f"read_todos missing in {mode}"


# ── build_capabilities returns (caps, permissions) ───────────────────────────


def test_build_capabilities_returns_caps_and_permissions(tmp_path: Path) -> None:
    caps, permissions = build_capabilities("edit", workspace_root=tmp_path)
    assert isinstance(caps, list)
    assert permissions is not None  # edit mode → evaluator loaded


def test_dangerous_edit_skips_permission_evaluator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dangerous-edit must NOT load `.zod/permissions.json`."""
    import local_runtime.harness.factory as factory_mod

    calls: list[Path | None] = []

    def _spy_load(workspace_root: Path | None):
        calls.append(workspace_root)
        from local_runtime.harness.permissions import PermissionEvaluator

        return PermissionEvaluator([])

    monkeypatch.setattr(factory_mod, "load_permissions", _spy_load)

    caps, permissions = build_capabilities(
        "dangerous-edit", workspace_root=tmp_path
    )
    assert permissions is None
    assert calls == []  # load_permissions was never called

    # Console capability has approval flags off and no evaluator.
    console = next(
        c for c in caps if type(c).__name__ == "HarnessConsoleCapability"
    )
    assert console.permissions is None
    assert console.require_write_approval is False
    assert console.require_execute_approval is False


def test_edit_mode_loads_permission_evaluator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import local_runtime.harness.factory as factory_mod

    calls: list[Path | None] = []

    def _spy_load(workspace_root: Path | None):
        calls.append(workspace_root)
        from local_runtime.harness.permissions import PermissionEvaluator

        return PermissionEvaluator([])

    monkeypatch.setattr(factory_mod, "load_permissions", _spy_load)

    _caps, permissions = build_capabilities("edit", workspace_root=tmp_path)
    assert permissions is not None
    assert calls == [tmp_path]


def test_plan_mode_loads_permission_evaluator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Plan mode still consults the evaluator (e.g. to deny reads under
    `secrets/`), even though mutating tools are filtered out."""
    import local_runtime.harness.factory as factory_mod

    calls: list[Path | None] = []

    def _spy_load(workspace_root: Path | None):
        calls.append(workspace_root)
        from local_runtime.harness.permissions import PermissionEvaluator

        return PermissionEvaluator([])

    monkeypatch.setattr(factory_mod, "load_permissions", _spy_load)

    _caps, permissions = build_capabilities("plan", workspace_root=tmp_path)
    assert permissions is not None
    assert calls == [tmp_path]


def test_plan_mode_uses_read_only_execute_evaluator(tmp_path: Path) -> None:
    caps, _permissions = build_capabilities("plan", workspace_root=tmp_path)
    console = next(c for c in caps if type(c).__name__ == "HarnessConsoleCapability")

    assert console.permissions is not None
    assert console.permissions.read_only_execute is True
    assert console.permissions.workspace_root == normalize_workspace_root(tmp_path)


@pytest.mark.asyncio
async def test_subagent_toolsets_include_read_only_execute(tmp_path: Path) -> None:
    from local_runtime.harness.capabilities.subagent.provider import (
        build_subagent_toolsets,
    )
    from local_runtime.harness.permissions import load_permissions
    from pydantic_ai.tools import RunContext
    from pydantic_ai.usage import RunUsage

    toolsets = build_subagent_toolsets(
        load_permissions(tmp_path, global_file=tmp_path / "nonexistent.json")
    )
    assert len(toolsets) == 1
    ctx = RunContext(
        deps=HarnessDeps(
            backend=build_backend(tmp_path),
        ),
        model=TestModel(),
        usage=RunUsage(),
    )
    names = set(await toolsets[0].get_tools(ctx))

    assert {"read", "glob", "grep", "execute"} <= names
    assert "write" not in names
    assert "edit" not in names


def test_prebuilt_runtime_default_mcp_bypasses_fresh_construction() -> None:
    """A pooled acquisition hands (server_id, toolset, instructions) tuples in
    as data; the builder must wrap them verbatim instead of constructing new
    per-build transports."""
    sentinel = object()
    caps, _ = build_capabilities(
        "edit",
        authenticated_zod_user={"id": "user-1"},
        runtime_default_mcp=[(MR_HUB_SERVER_ID, sentinel, "Use the tools.")],
    )
    default_caps = [c for c in caps if type(c).__name__ == "RuntimeDefaultMCPCapability"]
    assert len(default_caps) == 1
    assert default_caps[0].get_toolset() is sentinel


def test_empty_prebuilt_runtime_default_mcp_means_none() -> None:
    """[] means 'pooled acquisition ran and yielded nothing' — the builder
    must NOT fall back to fresh construction (None vs [] is load-bearing)."""
    caps, _ = build_capabilities(
        "edit",
        authenticated_zod_user={"id": "user-1"},
        runtime_default_mcp=[],
    )
    names = {type(c).__name__ for c in caps}
    assert "RuntimeDefaultMCPCapability" not in names
