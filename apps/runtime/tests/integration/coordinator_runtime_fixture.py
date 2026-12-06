"""Real daemon/transport for native Space Assistant acceptance; only upstream is scripted."""
from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import time
from pathlib import Path
from urllib.parse import quote

import uvicorn
from fastapi import Request
from local_runtime import main as runtime_main
from local_runtime.chat.sessions import SessionManager
from local_runtime.git.service import run_git
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.settings import RuntimeSettings
from local_runtime.version import get_runtime_version
from local_runtime.workspace.project_settings import merge_project_settings
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select

root = Path(os.environ["CAIRNLY_COORDINATOR_TEST_ROOT"])
os.environ["CAIRNLY_DATA_DIR"] = str(root / "runtime")
# Isolate home-based skill discovery in this test process without changing
# the user's HOME or adding a production test hook.
fixture_home = root / "os-home"
fixture_home.mkdir(parents=True, exist_ok=True)
Path.home = classmethod(lambda cls: fixture_home)
state = {"counter": 0, "requests": 0, "review": "SAFE", "operation": None, "manager": None}


class FixtureSessionManager(SessionManager):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        state["manager"] = self
        user = {"id": "qa-user", "email": "qa-user@example.invalid", "name": "Space Assistant QA"}

        async def authenticated(*args, **kwargs):
            return user

        async def expiry(*args, **kwargs):
            return time.time() + 3600

        async def gateway(method, path, *args, **kwargs):
            if path == "/v1/store/composer/resolve":
                return {"llm_id": (kwargs.get("json_body") or {}).get("llm_id"), "extra_tool_server_ids": []}
            if "llm" in path or "models" in path:
                return await catalog()
            return {"data": [], "items": [], "agents": [], "mcp_servers": []}

        self.auth.get_authenticated_user = authenticated
        self.auth.refresh_authenticated_user = authenticated
        self.auth.get_session_expires_at = expiry
        self.gateway.request_json = gateway

        def respond(messages, info):
            state["requests"] += 1
            if not info.function_tools:
                return ModelResponse(parts=[TextPart(state["review"])])
            is_manager = any(tool.name.startswith("manager_") for tool in info.function_tools)
            if not is_manager:
                state["worker_schemas"] = {tool.name: tool.parameters_json_schema for tool in info.function_tools}
            operation = state["operation"] if is_manager else state.get("worker_operation")
            if operation is None:
                return ModelResponse(parts=[TextPart("Space Assistant is ready.")])
            returned = next((part for message in messages for part in message.parts
                             if isinstance(part, ToolReturnPart) and part.tool_call_id == operation["id"]), None)
            if returned is not None:
                state["result" if is_manager else "worker_result"] = returned.content
                feedback_urls = [match.group(1) for message in messages for part in message.parts
                    if is_manager and isinstance(getattr(part, "content", None), str)
                    and 'kind="manager_worker_feedback"' in part.content
                    for match in re.finditer(r'chat_url="([^"]+)"', part.content)]
                source = f" [Worker]({feedback_urls[-1]})" if feedback_urls else ""
                return ModelResponse(parts=[TextPart("Verified the requested management step." + source)])
            names = {tool.name for tool in info.function_tools}
            if operation["tool"] not in names:
                return ModelResponse(parts=[TextPart("The requested operation is unavailable in this chat.")])
            return ModelResponse(parts=[ToolCallPart(operation["tool"], operation["args"], tool_call_id=operation["id"])])

        async def stream(messages, info):
            response = respond(messages, info)
            if any(isinstance(part, ToolCallPart) for part in response.parts):
                yield "I'll coordinate that step."
                await asyncio.sleep(0.2)
                if state.get("pause_before_tool"):
                    await state["reply_gate"].wait()
            elif state.get("hold_reply") and state.get("result") is not None:
                await state["reply_gate"].wait()
            for part in response.parts:
                if isinstance(part, ToolCallPart):
                    yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}
                else:
                    yield part.content

        async def build(*args, **kwargs):
            return FunctionModel(respond, stream_function=stream), LlmModelConfig(
                llm_id="qa-model", display_name="Space Assistant QA", model_name="qa-model",
            )

        async def review(*args, **kwargs):
            if state["review"] == "unavailable":
                raise RuntimeError("Controlled reviewer outage")
            return FunctionModel(respond)

        async def window(*args, **kwargs):
            return 100_000

        async def false(*args, **kwargs):
            return False

        async def none(*args, **kwargs):
            return None

        async def catalog(*args, **kwargs):
            return {"object": "list", "data": [{
                "id": "qa-model", "object": "model", "owned_by": "qa", "name": "Space Assistant QA",
                "display_name": "Space Assistant QA", "context_length": 100_000,
                "supports_reasoning": False, "capabilities": {"tools": True},
            }]}

        self.settings.auto_review_llm_id = "qa-reviewer"
        self.llm_registry.build_model_with_config = build
        self.llm_registry.build_model = review
        self.llm_registry.get_context_window = window
        self.llm_registry.is_user_configured_model = false
        self.llm_registry.custom_recovery_fingerprint = none
        self.llm_registry.openai_models_payload = catalog


async def main():
    root.mkdir(parents=True, exist_ok=True)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    gateway_url = f"http://127.0.0.1:{port}/test/gateway"
    os.environ["RUNTIME_API_GATEWAY_URL"] = gateway_url
    os.environ["RUNTIME_SUPABASE_URL"] = gateway_url
    settings = RuntimeSettings(
        dev_mode=True, default_user_id="qa-user", default_cwd=root,
        db_path=root / "runtime" / "index.db", lock_path=root / "runtime.lock",
        auth_path=root / "runtime" / "auth.json", registry_url="",
        api_gateway_url=gateway_url, supabase_url=gateway_url,
        chat_index_refresh_interval_seconds=0.05,
    )
    runtime_main.SessionManager = FixtureSessionManager
    app = runtime_main.create_runtime_app(settings, runtime_port=port)
    api = app.other_asgi_app

    @api.api_route("/test/gateway", methods=["GET", "HEAD"])
    @api.api_route("/test/gateway/{path:path}", methods=["GET", "HEAD", "POST"])
    async def gateway_probe(path: str = ""):
        return {"ok": True, "data": [], "items": []}

    @api.post("/test/control")
    async def control(request: Request):
        body = await request.json()
        state["counter"] += 1
        state["review"] = body.get("review", "SAFE")
        state["operation"] = {"id": f"qa-operation-{state['counter']}", "tool": body["tool"], "args": body.get("args", {})}
        state["hold_reply"] = body.get("hold_reply", False)
        state["pause_before_tool"] = body.get("pause_before_tool", False)
        if worker := body.get("worker_operation"):
            state["worker_operation"] = {"id": f"qa-worker-{state['counter']}", **worker}
        state["reply_gate"] = asyncio.Event()
        state.pop("result", None)
        return {"configured": True}

    @api.post("/test/release")
    async def release():
        state["hold_reply"] = False
        state["pause_before_tool"] = False
        state["reply_gate"].set()
        return {"released": True}

    @api.post("/test/index-evidence")
    async def index_evidence(request: Request):
        body = await request.json()
        manager = state["manager"]
        chat = await manager.chat_repository.get_chat(body["chat_id"])
        workspace_id = await manager.chat_repository.get_chat_workspace_id(chat.chat_id)
        await manager.message_store.append_user_turn(
            workspace_id=workspace_id, chat_id=chat.chat_id, content=body["content"],
        )
        return {"appended": True}

    @api.get("/test/state")
    async def current():
        manager = state["manager"]
        async with manager.session_factory() as session:
            chats = (await session.scalars(select(ChatModel).where(ChatModel.user_id == "qa-user"))).all()
        snapshots = []
        streams = []
        for chat in chats:
            snapshots.append({
                "id": chat.id, "workspace_id": chat.workspace_id, "title": chat.title, "status": chat.status,
                "history": await manager.message_store.read_ui_history(workspace_id=chat.workspace_id, chat_id=chat.id),
            })
            stream = await runtime_main.sio_server.stream_store.load(chat.id)
            if stream is not None:
                streams.append({
                    "chat_id": chat.id, "status": stream.status,
                    "error": stream.error, "error_code": stream.error_code,
                    "prompt_committed": stream.prompt_committed,
                    "pending_deferred": stream.pending_deferred,
                })
        return {
            "requests": state["requests"], "result": state.get("result"), "worker_result": state.get("worker_result"),
            "sourceWorkspaceId": state.get("source_workspace_id"), "sourcePath": str((root / "source").resolve()),
            "chats": snapshots, "streams": streams,
            "worker_schemas": state.get("worker_schemas", {}),
            "workspaces": [row.model_dump() for row in await manager.workspace_store.list()],
            "navigation": await manager.manager_thread.navigation_changes("qa-user"),
            "actions": await manager.manager_thread.list_actions("qa-user")
            if (await manager.manager_thread.settings("qa-user")).enabled else {"actions": []},
        }

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    while not server.started and not serving.done():
        await asyncio.sleep(0.02)
    if serving.done():
        await serving
        raise RuntimeError("Fixture daemon did not start")
    manager = state["manager"]
    source = (root / "source").resolve()
    source.mkdir()
    run_git(source, ["init", "--initial-branch=main"])
    run_git(source, ["config", "user.name", "Space Assistant QA"])
    run_git(source, ["config", "user.email", "qa@example.invalid"])
    (source / "tracked.txt").write_text("Space Assistant QA source\n")
    run_git(source, ["add", "."])
    run_git(source, ["commit", "-m", "QA source"])
    registered = await manager.workspace_store.upsert(str(source), workspace_key="local://" + quote(str(source), safe=""))
    state["source_workspace_id"] = registered.id
    merge_project_settings(settings.resolved_data_dir, registered.id, {"appearance": {"icon": "git-branch", "color": "teal"}})
    print(json.dumps({"ready": True, "port": port, "version": get_runtime_version(), "sourceWorkspaceId": registered.id}), flush=True)
    await serving


if __name__ == "__main__":
    asyncio.run(main())
