"""Isolated real Runtime/SDK socket and persistence pipeline with a local model.

The Node/Electron E2Es own the temporary directory and the loopback process.
No existing chats, credentials, MCP services, or hosted providers are used.
"""

# Runtime settings read the data-directory environment during import.
# ruff: noqa: E402

from __future__ import annotations

import asyncio
import json
import os
import shlex
import socket
import sys
from pathlib import Path

root = Path(os.environ["CAIRNLY_RECONNECT_TEST_ROOT"]).resolve()
os.environ["CAIRNLY_DATA_DIR"] = str(root / "data")

import httpx
import uvicorn
from fastapi import FastAPI, Request
from local_runtime.chat.sessions import SessionManager
from local_runtime.llm.clients import OpenAICompatibleLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from local_runtime.persistence.sql.stream_session_store import (
    CachedStreamSessionStore,
    SqliteStreamSessionStore,
)
from local_runtime.settings import VARIANT, RuntimeSettings
from local_runtime.version import get_runtime_version
from starlette.responses import StreamingResponse

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent


class ControlledModel(ScriptedLLM):
    def __init__(self):
        super().__init__([])
        self.release = asyncio.Event()
        self.failure = False
        self.stall_url = None

    async def _stream(self, messages, info):
        self.received.append(list(messages))
        self._i += 1
        yield "Partial response. "
        if self.stall_url:
            # Exercise the production HTTP client's actual 300-second read
            # deadline, not a mock exception or a shortened test timeout.
            async with make_llm_http_client() as client:
                async with client.stream("GET", self.stall_url) as response:
                    async for _ in response.aiter_bytes():
                        pass
        await self.release.wait()
        if self.failure:
            raise httpx.ReadTimeout("Controlled upstream connection stalled")
        yield "Finished response."


async def main():
    engine = await create_engine(root / "index.db")
    await init_tables(engine)
    db = await open_db(root / "index.db")
    factory = create_session_factory(engine)
    settings = RuntimeSettings(
        dev_mode=True, default_cwd=root, db_path=root / "index.db",
        default_user_id="user1",
        lock_path=root / "runtime.lock", auth_path=root / "auth.json",
        api_gateway_url="http://127.0.0.1:9", supabase_url="http://127.0.0.1:9",
    )
    heartbeat_options = {
        key: float(os.environ[f"CAIRNLY_RECONNECT_TEST_{key.upper()}"])
        for key in ("ping_interval", "ping_timeout")
        if f"CAIRNLY_RECONNECT_TEST_{key.upper()}" in os.environ
    }
    server = RuntimeSocketIOServer(
        cors_allowed_origins=[], prompt_queue_store=SqlitePromptQueueStore(factory),
        **heartbeat_options,
    )
    # Same wiring as main.py: reconnect snapshots are served from memory.
    server.stream_store = CachedStreamSessionStore(
        await SqliteStreamSessionStore.open(root / "streams.db")
    )
    # Real admission reads the current owner and workspace settings before
    # dispatch. Bind both to the same database and identity as the seeded chats.
    manager = SessionManager(settings, db, session_factory=factory)
    server.manager = manager
    models = {}
    agents = {}
    builds = {}
    stops = {}
    dropped_terminal_events = {}
    hold_terminal_events = set()
    admissions = {}
    get_ownership = manager.store.get_chat_ownership

    async def controlled_ownership(chat_id):
        if gates := admissions.get(chat_id):
            entered, release = gates
            if not entered.is_set():
                entered.set()
                await release.wait()
        return await get_ownership(chat_id)

    manager.store.get_chat_ownership = controlled_ownership
    handle_cancel = server.handle_cancel
    emit = server.sio.emit

    async def controlled_emit(event, data=None, *args, **kwargs):
        chat_id = data.get("chat_id") if isinstance(data, dict) else None
        if event == "done" and chat_id in hold_terminal_events:
            dropped_terminal_events[chat_id] = dropped_terminal_events.get(chat_id, 0) + 1
            return
        await emit(event, data, *args, **kwargs)

    server.sio.emit = controlled_emit

    async def controlled_cancel(sid, data):
        if gate := stops.get(data.get("chat_id")):
            await gate.wait()
        await handle_cancel(sid, data)

    server.handle_cancel = controlled_cancel
    api = FastAPI()
    child_calls = 0
    child_messages = []
    child_release = asyncio.Event()
    model_clients = []

    @api.post("/v1/chat/completions")
    async def child_completion(request: Request):
        nonlocal child_calls
        child_calls += 1
        attempt = child_calls
        body = await request.json()
        child_messages.append(body["messages"])

        async def chunks():
            command = f"{shlex.quote(sys.executable)} -c \"from pathlib import Path; p=Path('proof.txt'); p.write_text((p.read_text() if p.exists() else '')+'ran\\n'); print('command finished')\""
            delta = {"tool_calls": [{"index": 0, "id": "command-once", "type": "function", "function": {"name": "execute", "arguments": json.dumps({"command": command})}}]} if attempt == 1 else {"content": "Incomplete child response" if attempt == 2 else "Child recovered"}
            data = {"id": "child", "model": "controlled-child", "created": 1, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
            yield f"data: {json.dumps(data)}\n\n".encode()
            if attempt == 2:
                await child_release.wait()
            data["choices"][0].update(delta={}, finish_reason="tool_calls" if attempt == 1 else "stop")
            yield f"data: {json.dumps(data)}\n\n".encode()
            yield b"data: [DONE]\n\n"
        return StreamingResponse(chunks(), media_type="text/event-stream")

    async def get_agent(chat_id):
        if chat_id in builds:
            await builds[chat_id].wait()
        return agents[chat_id]

    manager._get_or_build_agent = get_agent

    @api.post("/seed/{chat_id}")
    async def seed(chat_id: str, request: Request):
        ws = root / "workspace"
        ws.mkdir(exist_ok=True)
        async with factory() as session:
            if await session.get(WorkspaceModel, "ws1") is None:
                session.add(WorkspaceModel(id="ws1", workspace_root=str(ws), client_context={}))
                await session.flush()
            if await session.get(ChatModel, chat_id) is None:
                session.add(ChatModel(id=chat_id, user_id="user1", workspace_id="ws1", title="Transport test"))
            await session.commit()
        await manager.message_store.init_chat(workspace_id="ws1", chat_id=chat_id)
        manager.chat_meta_store.init_chat(workspace_id="ws1", chat_id=chat_id)
        seeded = SeededStore(settings.resolved_data_dir, factory, manager.message_store, manager.chat_meta_store, chat_id=chat_id)
        data = await request.json()
        child_model = None
        if data.get("subagent_model_url"):
            model_url = data["subagent_model_url"]
            assert httpx.URL(model_url).host == "127.0.0.1", "Fixture model must be loopback"
            client = make_llm_http_client()
            model_clients.append(client)
            child_model = OpenAICompatibleLlmClient(http_client_factory=lambda _: client).build_model(
                LlmProviderConfig(id="local", kind="openai", display_name="Local fixture", base_url=f"{model_url}/v1", models=[]),
                LlmModelConfig(llm_id="local:child", model_name="controlled-child"), provider_preset("openai"),
            )
            models[chat_id] = ScriptedLLM([tool_step("subagent", {"description": "Run the foreground command once and report", "prompt": "Run the foreground command once and report", "subagent_type": "general-purpose", "mode": "async"}), text_step("Parent finished")])
        else:
            models[chat_id] = ControlledModel()
        agents[chat_id] = _build_turn_agent(seeded, ws, models[chat_id], chat_id=chat_id, subagent_model=child_model)
        async def create_agent():
            return agents[chat_id]
        await manager.chat_agents.get_or_create(chat_id, create_agent)
        return {"seeded": True}

    @api.post("/control/{chat_id}")
    async def control(chat_id: str, request: Request):
        data = await request.json()
        if data.get("hold_build"):
            builds[chat_id] = asyncio.Event()
        if data.get("release_build") and chat_id in builds:
            builds[chat_id].set()
        if data.get("hold_stop"):
            stops[chat_id] = asyncio.Event()
        if data.get("release_stop") and chat_id in stops:
            stops[chat_id].set()
        if "drop_terminal_events" in data:
            if data["drop_terminal_events"]:
                hold_terminal_events.add(chat_id)
            else:
                hold_terminal_events.discard(chat_id)
        if data.get("hold_admission"):
            admissions[chat_id] = (asyncio.Event(), asyncio.Event())
        if data.get("release_admission") and chat_id in admissions:
            admissions[chat_id][1].set()
        if data.get("finish") or data.get("fail"):
            if isinstance(models[chat_id], ControlledModel):
                models[chat_id].failure = bool(data.get("fail"))
                models[chat_id].release.set()
            else:
                child_release.set()
        if data.get("stop"):
            await agents[chat_id].request_stop()
        if "network_stall" in data:
            models[chat_id].stall_url = f"http://127.0.0.1:{listener.getsockname()[1]}/upstream-stall" if data["network_stall"] else None
        if "auth_token" in data:
            server.expected_auth_token = data["auth_token"]
        if data.get("disconnect_clients"):
            for sid, _ in list(server.sio.manager.get_participants("/", f"chat:{chat_id}")):
                await server.sio.disconnect(sid)
        return {"controlled": True}

    @api.get("/upstream-stall")
    async def upstream_stall():
        async def body():
            yield b": first heartbeat\n\n"
            await asyncio.Event().wait()
        return StreamingResponse(body(), media_type="text/event-stream")

    @api.get("/state/{chat_id}")
    async def state(chat_id: str):
        snapshot = await server.stream_store.load(chat_id)
        history = await manager.message_store.read_ui_history(workspace_id="ws1", chat_id=chat_id)
        return {
            "active": chat_id in server._active_chats,
            "dropped_terminal_events": dropped_terminal_events.get(chat_id, 0),
            "admission_waiting": chat_id in admissions and admissions[chat_id][0].is_set(),
            "queue_held": chat_id in server._held_queues,
            "queued_prompts": [item.model_dump(mode="json") for item in await server.prompt_queue_store.list(chat_id)],
            "agent_state": agents[chat_id].state.value if chat_id in agents else None,
            "model_calls": models[chat_id].steps_taken if chat_id in models else 0,
            "snapshot": snapshot.model_dump(mode="json") if snapshot else None,
            "history": history,
            "child_calls": child_calls,
            "child_messages": child_messages,
            "proof": (root / "workspace/proof.txt").read_text() if (root / "workspace/proof.txt").exists() else "",
        }

    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", int(os.environ.get("CAIRNLY_RECONNECT_TEST_PORT", "0"))))

    class ReadyServer(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets=sockets)
            print(json.dumps({
                "ready": True, "port": listener.getsockname()[1],
                "version": get_runtime_version(), "variant": VARIANT["variant"],
                "pingInterval": server.sio.eio.ping_interval,
                "pingTimeout": server.sio.eio.ping_timeout,
            }), flush=True)

    try:
        await ReadyServer(uvicorn.Config(server.as_asgi(api), log_level="error", lifespan="off")).serve(sockets=[listener])
    finally:
        for agent in agents.values():
            await agent.request_stop()
        tasks = [task for task in server._active_chats.values() if task is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await server.stream_store.close()
        for client in model_clients:
            await client.aclose()
        await db.close()
        await engine.dispose()


asyncio.run(main())
