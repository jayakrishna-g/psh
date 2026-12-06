"""Real TCP provider failure through Runtime turns, tools, persistence and snapshots."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.llm.clients import OpenAICompatibleLlmClient
from local_runtime.llm.presets import provider_preset
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.llm.schemas import LlmModelConfig, LlmProviderConfig
from local_runtime.main import RuntimeSocketIOServer
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.test_turn_e2e import _build_turn_agent


@pytest.mark.asyncio
@pytest.mark.parametrize("custom_provider,change_credentials", [(False, False), (True, False), (True, True)])
async def test_network_restore_resumes_without_client_and_keeps_completed_tool(
    seeded, runtime_settings, tmp_path, custom_provider, change_credentials
):
    requests = []
    online = False
    probe_seen = asyncio.Event()
    connections = set()

    def chunk(delta, finish=None):
        body = {
            "id": "fixture",
            "model": "fixture",
            "object": "chat.completion.chunk",
            "created": 1,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        return ("data: " + json.dumps(body) + "\n\n").encode()

    async def handle(reader, writer):
        task = asyncio.current_task()
        connections.add(task)
        try:
            header = await reader.readuntil(b"\r\n\r\n")
            if header.startswith(b"HEAD "):
                probe_seen.set()
                if online:
                    writer.write(
                        b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    await writer.drain()
                return
            headers = dict(
                line.split(b":", 1) for line in header.split(b"\r\n")[1:] if b":" in line
            )
            length = int(next(v for k, v in headers.items() if k.lower() == b"content-length"))
            requests.append(json.loads(await reader.readexactly(length)))
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            )
            if len(requests) == 1:
                await manager.steering_queue.enqueue(PromptMessage(
                    chat_id=seeded.chat_id, prompt="Recovery steering should arrive exactly once",
                ), source="user")
                payload = (
                    chunk(
                        {
                            "content": "Before tool. ",
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "file-1",
                                    "type": "function",
                                    "function": {
                                        "name": "write",
                                        "arguments": json.dumps(
                                            {"path": "made.txt", "content": "saved once"}
                                        ),
                                    },
                                }
                            ],
                        }
                    )
                    + chunk({}, "tool_calls")
                    + b"data: [DONE]\n\n"
                )
            elif len(requests) == 2:
                payload = chunk({"content": "Discard partial response"})
            else:
                payload = (
                    chunk({"content": "Recovered over TCP"})
                    + chunk({}, "stop")
                    + b"data: [DONE]\n\n"
                )
            writer.write(f"{len(payload):x}\r\n".encode() + payload + b"\r\n")
            if len(requests) != 2:
                writer.write(b"0\r\n\r\n")
            await writer.drain()
            # Second response deliberately ends before its final chunk: a real
            # broken stream, not a fabricated model or HTTP exception.
        finally:
            writer.close()
            await writer.wait_closed()
            connections.discard(task)

    provider = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = provider.sockets[0].getsockname()[1]
    server = RuntimeSocketIOServer()
    runtime_settings.default_user_id = seeded.user_id
    manager = SessionManager(runtime_settings, seeded.db, session_factory=seeded.session_factory)
    server.manager = manager
    await manager.start_model_recovery(server.resume_model_request)
    try:
        async with make_llm_http_client() as client:
            model = OpenAICompatibleLlmClient(http_client_factory=lambda _: client).build_model(
                LlmProviderConfig(
                    id="openai",
                    kind="openai",
                    display_name="test",
                    api_key="synthetic",
                    base_url=f"http://127.0.0.1:{port}/v1",
                    models=[],
                ),
                LlmModelConfig(llm_id="openai:fixture", model_name="fixture"),
                provider_preset("openai"),
            )
            workspace = tmp_path / "workspace"
            workspace.mkdir()
            agent = _build_turn_agent(seeded, workspace, SimpleNamespace(model=model))
            agent._steering_queue = manager.steering_queue
            agent._recovery_store = manager.recovery_store
            agent._recovery_owner = manager.recovery_owner
            agent._recovery_wait = manager.wait_for_model_connection
            if custom_provider:
                config = LlmProviderConfig(
                    id="custom", kind="openai", display_name="Custom",
                    api_key="synthetic", base_url=f"http://127.0.0.1:{port}/v1",
                    models=[LlmModelConfig(llm_id="mock-llm", model_name="fixture")],
                )
                await manager.llm_registry._store.save(config)
                manager.llm_registry._provider_preset = AsyncMock(return_value=provider_preset("openai"))
                original_build = agent._build

                async def custom_build():
                    await original_build()
                    agent._llm_is_user_configured = True
                    agent._custom_recovery_fingerprint = await manager.llm_registry.custom_recovery_fingerprint("mock-llm")
                    agent.workspace = SimpleNamespace(
                        get_tool_ui_info=lambda _: None, llm_registry=manager.llm_registry,
                    )

                agent._build = custom_build


            async def factory():
                return agent

            await manager.chat_agents.get_or_create(seeded.chat_id, factory)
            await server._activate_prompt(
                "runtime-test-no-client",
                PromptMessage(
                    chat_id=seeded.chat_id,
                    prompt="Write a file, then explain",
                ),
            )
            await asyncio.wait_for(probe_seen.wait(), 10)
            async with asyncio.timeout(5):
                while True:
                    snapshot = await server.stream_store.load(seeded.chat_id)
                    if (
                        snapshot.recovery_status
                        and snapshot.recovery_status.get("status") == "waiting_for_connection"
                    ):
                        break
                    await asyncio.sleep(0.01)
            assert len(requests) == 2
            record = await manager.recovery_store.get(seeded.chat_id)
            assert record.payload["gateway_backed"] is (not custom_provider)
            assert record.state == "waiting_for_connection"
            assert record.attempts == 1
            assert "Discard partial" not in snapshot.assistant_content
            assert (workspace / "made.txt").read_text() == "saved once"
            # A duplicate tool execution would overwrite this marker.
            (workspace / "made.txt").write_text("do not overwrite")
            turn = server._active_chats[seeded.chat_id]
            if change_credentials:
                await manager.llm_registry._store.save(config.model_copy(update={"api_key": "rotated"}))
            agent.invalidate()  # A workspace refresh must not cancel active recovery.
            online = True
            manager.wake_model_recovery()
            await asyncio.wait_for(turn, 10)
            if change_credentials:
                assert len(requests) == 2
                assert (await manager.recovery_store.get(seeded.chat_id)).state == "superseded"
                assert (workspace / "made.txt").read_text() == "do not overwrite"
                return
            assert agent._invalidated  # Rebuild only after the turn finishes.
            assert len(requests) == 3
            assert requests[1]["messages"] == requests[2]["messages"]
            assert json.dumps(requests[2]["messages"]).count("Recovery steering should arrive exactly once") == 1
            assert (workspace / "made.txt").read_text() == "do not overwrite"
            record = await manager.recovery_store.get(seeded.chat_id)
            assert record.state == "completed"
            assert record.attempts == 2
            snapshot = await server.stream_store.load(seeded.chat_id)
            assert snapshot.status == "done"
            assert "Recovered over TCP" in snapshot.assistant_content
            assert "Discard partial" not in snapshot.assistant_content
            assert snapshot.recovery_status is None
            history = await seeded.message_store.read_agent_history(
                workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
            )
            assert "Recovered over TCP" in repr(history)
            assert "Discard partial" not in repr(history)
            assert await manager.steering_queue.rows(seeded.chat_id) == []
            from local_runtime.persistence.chat.history_codec import load_for_ui
            ui = load_for_ui(await seeded.message_store.read_ui_history(
                workspace_id=seeded.workspace_id, chat_id=seeded.chat_id,
            ), chat_id=seeded.chat_id)
            assert sum(item["content"] == "Recovery steering should arrive exactly once" for item in ui) == 1
            assert "runtime_context" not in repr(ui)
    finally:
        await manager.model_recovery.close()
        await server.close()
        await manager.close_all()
        provider.close()
        await provider.wait_closed()
        await asyncio.gather(*connections, return_exceptions=True)
