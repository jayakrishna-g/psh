"""Real ChatAgent stop requests must reclaim the gateway model request."""

from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
from local_runtime.chat.stream.generator_adapter import stream_as_generator
from local_runtime.chat.stream.policies import CriticalBackpressure
from local_runtime.gateway.llm import StreamingOpenAIChatModel
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.settings import RuntimeSettings
from openai import AsyncOpenAI
from pydantic_ai import Agent
from pydantic_ai.providers.openai import OpenAIProvider

from tests.network.test_llm_socket_cleanup import gateway_socket as gateway_socket

__all__ = ["gateway_socket"]

# SDK initialization and filling a subscriber queue can be slow on busy workers.
# Only fixture readiness gets this budget; stop completion still has a 5s bound.
FIXTURE_READY_TIMEOUT = 30


@pytest.fixture(autouse=True)
def private_runtime_paths(monkeypatch, tmp_path):
    for key in tuple(os.environ):
        if key.startswith("CAIRNLY_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))


def _chat_agent(seeded, client, base, model_name):
    sdk = AsyncOpenAI(base_url=base + "/v1", api_key="synthetic", http_client=client, max_retries=0)
    model = StreamingOpenAIChatModel(model_name, provider=OpenAIProvider(openai_client=sdk))
    service = SimpleNamespace(
        get_chat=AsyncMock(return_value=SimpleNamespace(extra={}, metadata={})),
        update_chat=AsyncMock(),
    )
    chat = ChatAgent(
        chat_id=seeded.chat_id,
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=seeded.message_store,
            chat_meta_store=seeded.meta_store,
            auth=MagicMock(),
            gateway_url=base,
            session_factory=seeded.session_factory,
            settings=RuntimeSettings(
            _env_file=None,
            dev_mode=True,
            db_path=seeded.data_root / "runtime.db",
            lock_path=seeded.data_root / "runtime.lock",
            auth_path=seeded.data_root / "auth.json",
        ),
        ),
    )

    async def build(self):
        self.workspace_id = seeded.workspace_id
        self._user_id = "user1"
        self._llm_id = model_name
        self._llm_is_user_configured = True
        self.workspace = SimpleNamespace(get_tool_ui_info=lambda _: None)
        self._harness_mode = "edit"
        self._agent = Agent(model, name="socket-cleanup-probe")
        self._model = model
        self._backend = object()
        self._permissions = []
        self._context_window = 200_000
        self._capabilities = []

    chat._build = build.__get__(chat, ChatAgent)
    return chat


@pytest.mark.parametrize("phase", ["opening", "idle", "partial"])
async def test_runtime_user_stop_reclaims_model_stream(gateway_socket, seeded, phase):
    peer, transport, client, base, _ = gateway_socket
    chat = _chat_agent(seeded, client, base, phase)
    text_seen = asyncio.Event()
    events = []

    async def consume():
        async for event in chat.run_turn(prompt="Synthetic socket test"):
            events.append(event)
            if event.get("type") == "text_delta":
                text_seen.set()

    task = asyncio.create_task(consume())
    try:
        assert await asyncio.wait_for(peer.requests.get(), FIXTURE_READY_TIMEOUT) == "/" + phase
        if phase == "partial":
            await asyncio.wait_for(text_seen.wait(), FIXTURE_READY_TIMEOUT)
        pool = transport._current()
        await transport.reset(reason="fixture_chat_stop")
        assert await chat.request_stop()
        await asyncio.wait_for(task, 5)
        assert chat.state == ChatAgentState.IDLE
        assert events[-1]["type"] == "done"
        assert pool.in_flight == 0
        await peer.drained()
        assert peer.calls["/" + phase] == 1
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("queue_size", [1, 256])
@pytest.mark.parametrize("cancel_mode", ["stop", "shutdown"])
async def test_runtime_stop_during_output_backpressure_closes_model_stream(
    gateway_socket, seeded, queue_size, cancel_mode
):
    peer, transport, client, base, _ = gateway_socket
    chat = _chat_agent(seeded, client, base, "burst")
    blocked = asyncio.Event()
    put_blocked = asyncio.Event()
    release = asyncio.Event()

    class ObservedBackpressure(CriticalBackpressure):
        async def put(self, queue, event):
            if blocked.is_set() and queue.full():
                put_blocked.set()
            await super().put(queue, event)

    async def subscriber(event):
        if event.to_wire().get("type") == "text_delta":
            blocked.set()
            await release.wait()

    def subscribe(stream):
        stream.subscribe(subscriber, critical=True, strategy=ObservedBackpressure())

    source = chat.run_turn(prompt="Synthetic backpressure test")

    async def consume():
        async for _ in stream_as_generator(
            source,
            chat_id=chat.chat_id,
            maxsize=queue_size,
            setup_subscribers=subscribe,
        ):
            pass

    task = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(put_blocked.wait(), FIXTURE_READY_TIMEOUT)
        # The bounded subscriber is holding output; the producer can no longer
        # advance the model event iterator. Stop cancels that producer task.
        pool = transport._current()
        await transport.reset(reason="fixture_backpressured_chat")
        if cancel_mode == "stop":
            assert await chat.request_stop()
        else:
            await chat.cancel()
        release.set()
        await asyncio.wait_for(task, 5)
        assert pool.in_flight == 0
        assert chat.state == ChatAgentState.IDLE
        await peer.drained()
        history = load_for_ui(
            await seeded.message_store.read_ui_history(
                workspace_id=seeded.workspace_id,
                chat_id=seeded.chat_id,
            ),
            chat_id=seeded.chat_id,
        )
        assistant = [message for message in history if message["role"] == "assistant"]
        if cancel_mode == "stop":
            assert assistant[-1]["finish_reason"] == "user_stopped"
            assert "hello" in assistant[-1]["content"]
        else:
            assert all(message.get("finish_reason") != "user_stopped" for message in assistant)
        assert peer.calls["/burst"] == 1
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await source.aclose()
