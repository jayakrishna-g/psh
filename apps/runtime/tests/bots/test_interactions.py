"""Agent bot requests use the real transports and persist delivery before retry."""

import json
from types import SimpleNamespace

import httpx2
import pytest
from local_runtime.bots.errors import BotError
from local_runtime.bots.interactions import BotInteractions
from local_runtime.bots.request_store import BotRequestStore
from local_runtime.bots.service import BotCompletionsService
from local_runtime.bots.store import SqliteBotConversationStore
from local_runtime.network import http as network

REQUEST = "9d997daf-92db-4a39-9778-e442aec706fa"


class Auth:
    generation = 1
    user_id = "alice"

    async def capture_authenticated_account(self, *, expected_user_id):
        return (
            SimpleNamespace(user_id=self.user_id, generation=self.generation)
            if expected_user_id == self.user_id
            else None
        )

    async def authenticated_account_is_current(self, account):
        return (account.user_id, account.generation) == (self.user_id, self.generation)


@pytest.fixture
async def setup(runtime_settings, tmp_session_factory, tmp_path, monkeypatch):
    config = tmp_path / "bots.json"
    config.write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": "helper",
                        "name": "Helper",
                        "kind": "chat_completions",
                        "endpoint_url": "https://provider.example/v1/chat/completions",
                        "description": "Answers platform questions.",
                    },
                ]
            }
        )
    )
    runtime_settings.bots_config_path = config
    auth = Auth()
    state = {"sends": 0}

    async def provider(request):
        if request.url.host == "provider.example":
            state["sends"] += 1
            if state.get("endpoint_error"):
                return httpx2.Response(503, json={"error": "unavailable"})
            return httpx2.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {"content": "Use the infrastructure dashboard."},
                            "finish_reason": "stop",
                        }
                    ]
                },
            )
        raise AssertionError(request.url)

    transport = network.RuntimeTransport(
        build_pool=lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider))
    )
    monkeypatch.setattr(network, "runtime_transport", lambda: transport)
    completion = BotCompletionsService(
        settings=runtime_settings, auth=auth, store=SqliteBotConversationStore(tmp_session_factory)
    )
    store = BotRequestStore(tmp_session_factory)
    tools = BotInteractions(
        settings=runtime_settings, auth=auth, completions=completion, store=store
    )
    yield tools, state, auth, config, store, completion
    await completion.close()
    await transport.shutdown()


async def test_search_uses_admin_purpose_and_omits_connection_details(setup):
    tools, state, *_ = setup
    found = await tools.search("alice", "platform questions")
    assert [bot["id"] for bot in found] == ["helper"]
    assert "description" in found[0]
    assert "endpoint_url" not in str(found)
    assert state["sends"] == 0


async def test_agent_uses_the_admin_catalog_by_default_and_honors_disabled_entries(
    setup, monkeypatch
):
    from local_runtime.gateway.proxy import GatewayProxy
    from cairnly_sdk.bots import BotCatalogWrite

    tools, state, _, config, *_ = setup
    definitions = json.loads(config.read_text())["bots"]
    catalog = {
        "bots": [BotCatalogWrite(bot=bot).bot.model_dump() for bot in definitions],
        "discovery": False,
    }
    tools.settings.bots_config_path = None

    async def managed_catalog(self, **kwargs):
        assert kwargs["path"] == "/v1/store/bots"
        return catalog

    monkeypatch.setattr(GatewayProxy, "request_json", managed_catalog)
    found = await tools.search("alice", "platform")
    assert found[0]["id"] == "helper"
    await tools.request("alice", "helper", "Where can I check job health?", REQUEST)
    assert (await tools.response("alice", "helper", REQUEST, wait_seconds=2))[
        "status"
    ] == "complete"
    catalog["bots"] = []
    with pytest.raises(BotError):
        await tools.request("alice", "helper", "Where can I check job health?", REQUEST)
    assert state["sends"] == 1


async def test_completion_request_and_response_use_the_runtime_producer(setup):
    tools, state, *_ = setup
    await tools.request("alice", "helper", "Where do I check job health?", REQUEST)
    result = await tools.response("alice", "helper", REQUEST, wait_seconds=2)
    assert result["status"] == "complete"
    assert result["messages"][-1]["text"] == "Use the infrastructure dashboard."
    await tools.request("alice", "helper", "Where do I check job health?", REQUEST)
    assert state["sends"] == 1


async def test_failed_completion_requests_are_read_again_without_retrying_the_provider(setup):
    tools, state, *_ = setup
    state["endpoint_error"] = True
    await tools.request("alice", "helper", "Hi", REQUEST)
    assert (await tools.response("alice", "helper", REQUEST, wait_seconds=2))["status"] == "error"
    await tools.request("alice", "helper", "Hi", REQUEST)
    await tools.response("alice", "helper", REQUEST, wait_seconds=2)
    assert state["sends"] == 1


async def test_a_replayed_request_cannot_cross_a_transport_reconfiguration(setup):
    tools, state, _, config, *_ = setup
    await tools.request("alice", "helper", "Hi", REQUEST)
    await tools.response("alice", "helper", REQUEST, wait_seconds=2)
    config.write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": "helper",
                        "name": "Helper",
                        "kind": "chat_completions",
                        "endpoint_url": "https://provider.example/v2/chat/completions",
                    }
                ]
            }
        )
    )
    with pytest.raises(BotError) as caught:
        await tools.request("alice", "helper", "Hi", REQUEST)
    assert caught.value.status == 409
    assert state["sends"] == 1


async def test_removed_bots_and_other_accounts_cannot_reuse_receipts(setup):
    tools, state, auth, config, *_ = setup
    await tools.request("alice", "helper", "Hi", REQUEST)
    await tools.response("alice", "helper", REQUEST, wait_seconds=2)
    auth.user_id = "bob"
    with pytest.raises(BotError):
        await tools.response("alice", "helper", REQUEST)
    with pytest.raises(BotError):
        await tools.response("bob", "helper", REQUEST)
    auth.user_id = "alice"
    config.write_text('{"bots": []}')
    with pytest.raises(BotError):
        await tools.response("alice", "helper", REQUEST)
    assert state["sends"] == 1


async def test_agent_can_find_request_and_read_a_bot_reply(setup):
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )
    from local_runtime.harness.deps import HarnessDeps
    from pydantic_ai import Agent
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import FunctionModel

    tools, state, *_ = setup

    def model(messages, info):
        definitions = {tool.name: tool for tool in info.function_tools}
        assert {"search_bots", "request_bot", "get_bot_response"} <= definitions.keys()
        assert "account_id" not in definitions["request_bot"].parameters_json_schema["properties"]
        returns = [
            part
            for message in messages
            for part in message.parts
            if isinstance(part, ToolReturnPart)
        ]
        if not returns:
            return ModelResponse(
                parts=[ToolCallPart("search_bots", {"query": "platform"}, tool_call_id="search")]
            )
        if returns[-1].tool_name == "search_bots":
            assert returns[-1].content[0]["id"] == "helper"
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "request_bot",
                        {"bot_id": "helper", "message": "Where do I check job health?"},
                        tool_call_id="ask",
                    )
                ]
            )
        if returns[-1].tool_name == "request_bot":
            return ModelResponse(
                parts=[
                    ToolCallPart(
                        "get_bot_response",
                        {
                            "bot_id": "helper",
                            "request_id": returns[-1].content["request_id"],
                            "wait_seconds": 2,
                        },
                        tool_call_id="read",
                    )
                ]
            )
        return ModelResponse(parts=[TextPart(returns[-1].content["messages"][-1]["text"])])

    capabilities = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode="dangerous-edit",
                bot_interactions=tools,
                authenticated_cairnly_user={"id": "alice"},
            )
        )
        .add_bots()
        .build()
        .capabilities
    )
    agent = Agent(FunctionModel(model), deps_type=HarnessDeps, capabilities=capabilities)
    result = await agent.run(
        "Ask @bot:helper about job health",
        deps=HarnessDeps(backend=None, user_id="alice", chat_id="chat-1", message_id="turn-1"),
    )
    assert result.output == "Use the infrastructure dashboard."
    assert state["sends"] == 1


async def test_bot_requests_follow_the_chat_permission_mode(setup):
    from local_runtime.harness.capabilities.builder import (
        CapabilityBuildContext,
        HarnessCapabilityBuilder,
    )
    from local_runtime.harness.deps import HarnessDeps
    from pydantic_ai import Agent, DeferredToolRequests
    from pydantic_ai.messages import ModelResponse, ToolCallPart
    from pydantic_ai.models.function import FunctionModel

    service, state, *_ = setup
    deps = HarnessDeps(backend=None, user_id="alice", chat_id="chat", message_id="turn")

    def request(_messages, info):
        return ModelResponse(
            parts=[
                ToolCallPart(
                    "request_bot", {"bot_id": "helper", "message": "Hi"}, tool_call_id="send"
                )
            ]
        )

    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(
            mode="edit",
            bot_interactions=service,
            authenticated_cairnly_user={"id": "alice"},
        )
    ).add_bots()
    result = await Agent(
        FunctionModel(request),
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
        capabilities=builder.build().capabilities,
    ).run("Ask IRON", deps=deps)
    assert isinstance(result.output, DeferredToolRequests)
    assert result.output.approvals[0].tool_name == "request_bot"
    assert state["sends"] == 0
    plan = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode="plan",
                bot_interactions=service,
                authenticated_cairnly_user={"id": "alice"},
            )
        )
        .add_bots()
        .build()
        .capabilities[0]
    )
    assert "request_bot" not in plan.get_toolset().tools
    assert {"search_bots", "get_bot_response"} <= plan.get_toolset().tools.keys()


async def test_approved_request_replay_keeps_its_delivery_uuid_across_agent_recovery(setup):
    from local_runtime.harness.capabilities.bots import BotsCapability
    from local_runtime.harness.deps import HarnessDeps
    from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import FunctionModel

    service, state, *_ = setup
    deps = HarnessDeps(backend=None, user_id="alice", chat_id="chat", message_id="turn")

    def model(messages, info):
        if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("Sent")])
        return ModelResponse(
            parts=[
                ToolCallPart(
                    "request_bot", {"bot_id": "helper", "message": "Hi"}, tool_call_id="send"
                )
            ]
        )

    def agent():
        return Agent(
            FunctionModel(model),
            deps_type=HarnessDeps,
            output_type=[str, DeferredToolRequests],
            capabilities=[
                BotsCapability(service=service, account_id="alice", require_approval=True)
            ],
        )

    pending = await agent().run("Ask IRON", deps=deps)
    assert isinstance(pending.output, DeferredToolRequests)
    assert state["sends"] == 0
    for _ in range(2):
        recovered = await agent().run(
            message_history=pending.all_messages(),
            deps=deps,
            deferred_tool_results=DeferredToolResults(approvals={"send": True}),
        )
        receipts = [
            part.content
            for message in recovered.new_messages()
            for part in message.parts
            if isinstance(part, ToolReturnPart) and part.tool_name == "request_bot"
        ]
        assert receipts[0]["request_id"] == "db4a3177-fd3d-57b3-b458-6a6208be543b"
    await service.response(
        "alice", "helper", "db4a3177-fd3d-57b3-b458-6a6208be543b", wait_seconds=2
    )
    assert state["sends"] == 1
