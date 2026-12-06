"""Real isolated Runtime for the Desktop foreground/background acceptance test.

Only model selection is scripted. ChatAgent, Console, process ownership,
Socket.IO, background polling and persistence use their production paths.
"""
# Runtime data settings must be isolated before importing the composition root.
# ruff: noqa: E402

from __future__ import annotations

import asyncio
import json
import os
import shlex
import socket
import sys
from dataclasses import asdict
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request

root = Path(os.environ["CAIRNLY_EXECUTE_TEST_ROOT"]).resolve()
os.environ["CAIRNLY_DATA_DIR"] = str(root / "data")

from local_runtime.chat.http_router import router as chat_router
from local_runtime.chat.sessions import SessionManager
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.persistence.sql.session import create_engine, create_session_factory, init_tables
from local_runtime.persistence.sql.stream_session_store import SqliteStreamSessionStore
from local_runtime.settings import RuntimeSettings

from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent


async def main():
    engine = await create_engine(root / "index.db")
    await init_tables(engine)
    db = await open_db(root / "index.db")
    factory = create_session_factory(engine)
    settings = RuntimeSettings(
        dev_mode=True,
        default_user_id="user1",
        default_cwd=root,
        db_path=root / "index.db",
        lock_path=root / "runtime.lock",
        auth_path=root / "auth.json",
        api_gateway_url="http://127.0.0.1:9",
        supabase_url="http://127.0.0.1:9",
    )
    server = RuntimeSocketIOServer(cors_allowed_origins=[])
    server.expected_auth_token = "isolated-execute-test"
    server.stream_store = await SqliteStreamSessionStore.open(root / "streams.db")
    server.prompt_queue_store = SqlitePromptQueueStore(factory)
    manager = SessionManager(
        settings,
        db,
        session_factory=factory,
        emit_stream_event=server.emit_to_chat,
        task_wakeup=server.submit_task_wakeup,
    )
    server.manager = manager
    agents = {}
    models = {}
    api = FastAPI()
    api.state.manager = manager
    api.include_router(chat_router)

    async def get_agent(chat_id):
        return agents[chat_id]

    manager._get_or_build_agent = get_agent

    @api.post("/seed/{chat_id}")
    async def seed(chat_id: str, request: Request):
        data = await request.json()
        ws = root / "workspace"
        ws.mkdir(exist_ok=True)
        # exec preserves the child PID; each launch leaves an independent
        # record so a handoff that mistakenly reruns the command is observable.
        child = (
            "import os,time,sys; from pathlib import Path; "
            f"Path({chat_id + '.launches'!r}).open('a').write(str(os.getpid())+'\\n'); "
            "print('before-handoff pid='+str(os.getpid()),flush=True); "
            + (
                f"progress_gate=Path({chat_id + '.progress'!r}); "
                "exec('while not progress_gate.exists(): time.sleep(0.02)'); "
                f"print({data['progress_output']!r},flush=True); "
                if data.get("progress_output")
                else ""
            )
            + f"gate=Path({chat_id + '.release'!r}); "
            "exec('while not gate.exists(): time.sleep(0.02)'); "
            "print('after-handoff pid='+str(os.getpid()),flush=True); "
            + ("time.sleep(120)" if data.get("stop") else f"sys.exit({data.get('exit_code', 0)})")
        )
        command = f"exec {shlex.quote(sys.executable)} -u -c {shlex.quote(child)}"
        async with factory() as session:
            if await session.get(WorkspaceModel, "ws1") is None:
                session.add(WorkspaceModel(id="ws1", workspace_root=str(ws), client_context={}))
                await session.flush()
            session.add(
                ChatModel(id=chat_id, user_id="user1", workspace_id="ws1", title="Execute handoff")
            )
            await session.commit()
        await manager.message_store.init_chat(workspace_id="ws1", chat_id=chat_id)
        manager.chat_meta_store.init_chat(workspace_id="ws1", chat_id=chat_id)
        seeded = SeededStore(
            settings.resolved_data_dir,
            factory,
            manager.message_store,
            manager.chat_meta_store,
            chat_id=chat_id,
        )
        steps = [
            tool_step(
                "execute",
                {
                    "command": command,
                    **({"description": data["description"]} if data.get("description") else {}),
                    **({} if data.get("default_timeout") else {"timeout": data.get("timeout", 30)}),
                },
                "execute-test",
            ),
        ]
        if data.get("listen"):
            steps += [
                tool_step(
                    "task_listen",
                    {"shell_id": "bg_1", **data.get("listen_options", {})},
                    "listen-test",
                )
            ]
        steps += [text_step("The command was handed off.")]
        if data.get("listen"):
            steps += [
                text_step("Woke up when the task completed."),
            ]
        models[chat_id] = ScriptedLLM(steps)
        agents[chat_id] = _build_turn_agent(
            seeded,
            ws,
            models[chat_id],
            chat_id=chat_id,
            task_listener=manager.task_listener,
        )

        agents[chat_id]._steering_queue = manager.steering_queue

        async def create_agent():
            return agents[chat_id]

        await manager.chat_agents.get_or_create(chat_id, create_agent)
        return {"command": command}

    @api.post("/release/{chat_id}")
    async def release(chat_id: str):
        (root / "workspace" / f"{chat_id}.release").touch()
        return {"released": True}

    @api.post("/progress/{chat_id}")
    async def progress(chat_id: str):
        (root / "workspace" / f"{chat_id}.progress").touch()
        return {"released": True}

    @api.post("/seed-subagent/{chat_id}")
    async def seed_subagent(chat_id: str):
        from datetime import datetime

        from subagents_pydantic_ai.message_bus import TaskManager
        from subagents_pydantic_ai.types import TaskHandle, TaskStatus
        agent = agents[chat_id]
        registry = TaskManager()
        handle = TaskHandle(task_id="child-control", subagent_name="general-purpose", description="Cancellable agent task")
        handle.status = TaskStatus.RUNNING
        handle.started_at = datetime.now()
        # A detached child mid-command: only registry snapshots describe it,
        # and cancellation ends the command without a result.
        handle.detached = True
        handle.activity = {handle.task_id: {
            "taskId": handle.task_id, "parentToolCallId": None, "depth": 1,
            "subagentType": "general-purpose", "description": handle.description,
            "status": "running", "text": "Running the test suite.", "thinking": "",
            "toolCalls": [{"toolCallId": "child-exec", "name": "execute",
                           "args": '{"command": "npm test"}', "state": "started"}],
            "startedAt": handle.started_at.timestamp() * 1000,
        }}
        registry.handles[handle.task_id] = handle

        async def work():
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                handle.status = TaskStatus.CANCELLED
                handle.error = "Stopped from the Tasks panel"
                raise
            finally:
                handle.completed_at = datetime.now()
                registry.cleanup_task(handle.task_id)

        registry.tasks[handle.task_id] = asyncio.create_task(work())
        agent._retained_task_managers = (*getattr(agent, "_retained_task_managers", ()), registry)
        manager.task_listener.listen_many(chat_id, agent._backend, [handle.task_id], task_managers=[registry])
        await manager._poll_background_counts()
        return {"task_id": handle.task_id}

    @api.get("/state/{chat_id}")
    async def state(chat_id: str):
        agent = agents[chat_id]
        launches = root / "workspace" / f"{chat_id}.launches"
        return {
            "active": chat_id in server._active_chats,
            "launches": launches.read_text().splitlines() if launches.exists() else [],
            "background": agent.background_task_snapshots(),
            "subagent_tasks": manager.subagent_tasks_for_chat(chat_id),
            "processes": [asdict(p) for p in agent._backend.list_background()],
            "history": load_for_ui(
                await manager.message_store.read_ui_history(workspace_id="ws1", chat_id=chat_id),
                chat_id=chat_id,
            ),
            "model_calls": models[chat_id].steps_taken,
            "model_inputs": [[part.content for message in messages for part in message.parts
                              if isinstance(getattr(part, "content", None), str)]
                             for messages in models[chat_id].received],
            "wakeups": [
                part.content
                for message in models[chat_id].last_messages
                for part in message.parts
                if isinstance(getattr(part, "content", None), str)
                and part.content.startswith('<runtime_context kind="task_notification"')
            ],
        }

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))

    class ReadyServer(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets=sockets)
            print(json.dumps({"ready": True, "port": listener.getsockname()[1]}), flush=True)

    await manager.start_background_task_poll(interval_seconds=0.1)
    try:
        await ReadyServer(
            uvicorn.Config(server.as_asgi(api), log_level="error", lifespan="off")
        ).serve(sockets=[listener])
    finally:
        await manager.stop_background_task_poll()
        await server.close()
        for agent in agents.values():
            await agent.request_stop()
            await agent.close()
        await asyncio.gather(
            *(t for t in server._active_chats.values() if t), return_exceptions=True
        )
        await server.stream_store.close()
        await db.close()
        await engine.dispose()


asyncio.run(main())
