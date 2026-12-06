from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from local_runtime.chat.http_router import all_chats_router
from local_runtime.chat.sessions import SessionManager


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await runtime.manager_thread.configure("test-user", enabled=True)
    yield runtime
    await runtime.close_all()


async def test_chat_references_share_one_stable_url_across_catalog_reads_search_and_renames(runtime, tmp_path):
    service = runtime.manager_thread
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path / "project"), name="Project")
    created = await service.create_chat("test-user", workspace["id"], title="Original title")
    chat_id = created["chat_id"]
    url = f"cairnly://workspace/{workspace['id']}/chat/{chat_id}"
    assert created.get("chat_url") == url
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=chat_id, content="Review the navigation regression"
    )
    assert (await service.overview("test-user"))["chats"][0]["chat_url"] == url
    assert (await service.read_chat("test-user", chat_id))["chat_url"] == url
    renamed = await service.update_chat("test-user", chat_id, title="New title")
    assert renamed["chat_url"] == url
    await service.context_index.refresh("test-user")
    matches = (await service.search_chats("test-user", "navigation"))["matches"]
    assert matches and all(match["chat_url"] == url for match in matches)
    await service.archive_chat("test-user", chat_id)
    assert (await service.archives("test-user"))["chats"][0]["chat_url"] == url
    assert (await service.restore_chat("test-user", chat_id))["chat_url"] == url


async def test_chat_urls_are_not_projected_for_foreign_or_internal_chats(runtime, tmp_path):
    service = runtime.manager_thread
    internal = await service.ensure_session("test-user", llm_id="test-model")
    foreign_workspace = await runtime.workspace_store.upsert(str(tmp_path / "foreign"))
    foreign = await runtime.store.create_chat(user_id="someone-else", workspace_id=foreign_workspace.id)
    overview = await service.overview("test-user")
    assert overview["chats"] == []
    assert foreign.chat_id not in str(overview) and internal["chat_id"] not in str(overview)


async def test_chat_reference_resolves_the_owned_chat_actual_workspace_without_a_model(runtime, tmp_path):
    workspace = await runtime.workspace_store.upsert(str(tmp_path / "existing"))
    chat = await runtime.store.create_chat(user_id="test-user", workspace_id=workspace.id, title="Existing chat")
    await runtime.manager_thread.configure("test-user", enabled=False)
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(all_chats_router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        response = await client.get(f"/api/chats/{chat.chat_id}/reference")
    assert response.status_code == 200
    reference = response.json()
    assert reference["workspace_id"] == workspace.id
    assert reference["workspace_root"] == str(tmp_path / "existing")
    assert reference["workspace_key"] is None
    assert reference["chat_url"] == f"cairnly://workspace/{workspace.id}/chat/{chat.chat_id}"
    assert reference["workspace_archived"] is False
    assert "messages" not in reference and "client_context" not in reference
    assert runtime.chat_agents.get(chat.chat_id) is None


async def test_chat_reference_rejects_foreign_chats_and_reports_archival_without_restoring(runtime, tmp_path):
    workspace = await runtime.workspace_store.upsert(str(tmp_path / "project"))
    chat = await runtime.store.create_chat(user_id="test-user", workspace_id=workspace.id)
    foreign = await runtime.store.create_chat(user_id="someone-else", workspace_id=workspace.id)
    await runtime.chat_repository.archive_chat(chat.chat_id, user_id="test-user")
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(all_chats_router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        assert (await client.get(f"/api/chats/{foreign.chat_id}/reference")).status_code == 404
        archived = await client.get(f"/api/chats/{chat.chat_id}/reference")
    assert archived.status_code == 200
    assert archived.json()["status"] == "archived"
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).status == "archived"


async def test_coordinator_receives_and_uses_catalog_chat_urls_in_its_real_tool_loop(runtime, monkeypatch, tmp_path):
    from types import SimpleNamespace

    from local_runtime.harness.deps import HarnessDeps
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    service = runtime.manager_thread
    manager = await service.ensure_session("test-user", llm_id="test-model")
    workspace = await runtime.workspace_store.upsert(str(tmp_path / "existing"))
    worker = await runtime.store.create_chat(user_id="test-user", workspace_id=workspace.id, title="API review")

    def respond(messages, info):
        if not info.function_tools:
            return ModelResponse(parts=[TextPart("SAFE")])
        returns = [part for message in messages for part in message.parts
                   if isinstance(part, ToolReturnPart) and part.tool_name == "manager_overview"]
        if not returns:
            return ModelResponse(parts=[ToolCallPart("manager_overview", {}, tool_call_id="catalog")])
        chat = returns[-1].content["chats"][0]
        return ModelResponse(parts=[TextPart(f"[{chat['title']}]({chat['chat_url']}) is idle.")])

    async def stream(messages, info):
        for part in respond(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}
            else:
                yield part.content

    async def model(*args, **kwargs):
        return FunctionModel(respond, stream_function=stream), SimpleNamespace(
            display_name="Test model", model_name="test-model", reasoning_levels=[],
            supports_reasoning=False, default_reasoning_effort=None,
        )

    async def context_window(*args, **kwargs):
        return 100_000

    async def not_custom(*args, **kwargs):
        return False

    async def fingerprint(*args, **kwargs):
        return None

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", not_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", fingerprint)
    cached = await runtime._get_or_build_agent(manager["chat_id"])
    built = await cached._runtime_builder.build(owner=cached)
    result = await built.agent.run("Show my chats", deps=HarnessDeps(
        backend=built.backend, user_id="test-user", chat_id=manager["chat_id"],
    ))
    assert result.output == f"[API review](cairnly://workspace/{workspace.id}/chat/{worker.chat_id}) is idle."
    assert runtime.chat_agents.get(worker.chat_id) is None
