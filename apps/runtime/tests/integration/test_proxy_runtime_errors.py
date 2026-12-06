"""Production proxy HTTP/SSE -> real Runtime agent, retry, fallback and history.

Only upstream generation, catalog and identity are synthetic. The proxy runs in
its own dependency environment and sends real HTTP over loopback.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import local_runtime.chat.agent as agent_module
import local_runtime.chat.turn.recovery as turn_recovery_module
import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.request_recovery import ModelRequestRecovery
from local_runtime.chat.services import ChatServices
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.chat.turn.stream_errors import classify_stream_error
from local_runtime.composer import normalize_composer_preferences
from local_runtime.error_messages import error_body_type
from local_runtime.gateway.llm import StreamingOpenAIChatModel, make_gateway_http_client
from local_runtime.gateway.request_delta import GatewayDeltaPolicy
from local_runtime.gateway.request_gzip import GatewayGzipPolicy
from local_runtime.llm.retry_transport import make_llm_http_client
from local_runtime.persistence.chat.request_recovery import RecoveryStore
from openai import AsyncOpenAI
from pydantic_ai import Agent
from pydantic_ai.providers.openai import OpenAIProvider

from tests.agent_streams import stream_events

# The production llm-proxy lives in the hosted services repository. Point
# CAIRNLY_LLM_PROXY_DIR at a prepared checkout of it (its .venv synced) to run
# these cross-service cases; CAIRNLY_LLM_PROXY_PYTHONPATH adds anything else its
# server needs on sys.path (its own cairnly_sdk, for one).
_PROXY_DIR = os.environ.get("CAIRNLY_LLM_PROXY_DIR", "").strip()
_PROXY_PYTHONPATH = os.environ.get("CAIRNLY_LLM_PROXY_PYTHONPATH", "").strip()
pytestmark = pytest.mark.skipif(
    not _PROXY_DIR,
    reason="needs the hosted llm-proxy (services repository); set CAIRNLY_LLM_PROXY_DIR to run",
)


@pytest.fixture(autouse=True)
async def isolated_runtime_pool():
    # Each pytest case owns a fresh event loop, unlike a running daemon.
    from local_runtime.network.http import shutdown_runtime_transport

    await shutdown_runtime_transport()
    yield
    await shutdown_runtime_transport()


@pytest.fixture(scope="module")
def proxy_url(tmp_path_factory):
    proxy = Path(_PROXY_DIR)
    python = proxy / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    assert python.exists(), f"Prepare {proxy} with uv sync --locked"
    temp = tmp_path_factory.mktemp("proxy-runtime")
    port_file = temp / "port"
    env = {
        **os.environ,
        "LOAD_INFRA_ENV": "0",
        "PYTHONPATH": os.pathsep.join(filter(None, [str(proxy), _PROXY_PYTHONPATH])),
        "LITELLM_LOCAL_MODEL_COST_MAP": "True",
        "POSTHOG_PROJECT_API_KEY": "",
    }
    with (temp / "proxy.log").open("w") as log:
        process = subprocess.Popen(
            [str(python), str(proxy / "tests/runtime_bridge_server.py"), str(port_file)],
            cwd=proxy,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            with httpx.Client(trust_env=False, timeout=0.5) as client:
                # Cold imports exceed a minute on loaded native machines (77s
                # measured on macOS). This fixture checks request behavior,
                # not service startup speed; keep its allowance separate from
                # the request deadlines exercised below.
                deadline = time.monotonic() + 180
                while time.monotonic() < deadline:
                    assert process.poll() is None, (temp / "proxy.log").read_text()
                    if port_file.exists():
                        url = "http://127.0.0.1:" + port_file.read_text()
                        try:
                            if client.get(url + "/health").status_code == 200:
                                break
                        except httpx.TransportError:
                            pass
                    time.sleep(0.05)
                else:
                    pytest.fail("Proxy fixture did not start: " + (temp / "proxy.log").read_text())
            yield url
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


@pytest.mark.asyncio
@pytest.mark.parametrize("upload", ["json", "gzip", "delta"])
@pytest.mark.parametrize("phase", ["headers", "stream"])
@pytest.mark.parametrize(
    "kind,attempts,switch",
    [
        ("connection", 5, True),
        ("timeout", 5, True),
        ("server", 5, True),
        ("unavailable", 5, True),
        ("after_tool", 6, True),
        ("recover", 3, False),
        # A rate limit is waited out on the same model; the proxy lifts it after two.
        ("rate", 3, False),
        ("rate_type", 3, False),
        ("rate_code", 3, False),
        ("invalid_content", 5, True),
        ("invalid_content_recover", 3, False),
        ("rejected", 1, True),
        ("missing", 1, True),
        ("auth", 1, False),
        ("permission", 1, False),
        ("budget", 1, False),
        ("policy", 1, False),
        ("policy_prompt", 1, False),
        ("policy_safety", 1, False),
        ("guardrail", 1, False),
        ("config", 1, False),
    ],
)
async def test_proxy_failure_drives_real_runtime_turn(
    proxy_url, seeded, tmp_path, monkeypatch, phase, kind, attempts, switch, upload
):
    rate_limited = kind in {"rate", "rate_type", "rate_code"}
    recovers = kind in {"recover", "invalid_content_recover"} or rate_limited

    async def no_sleep(_):
        pass

    # The proxy's Retry-After is 0,
    # and an in-band 429 (stream phase) has none, so neither may wait.
    from local_runtime.chat import rate_limit_wait

    monkeypatch.setattr(rate_limit_wait, "_MIN_WAIT_SECONDS", 0.0)
    monkeypatch.setattr(
        agent_module,
        "ModelRateLimitWait",
        # Whatever the default back-off, these turns must not sleep.
        lambda **kw: rate_limit_wait.ModelRateLimitWait(**{**kw, "default_wait": 0.0}),
    )

    monkeypatch.setattr(
        turn_recovery_module,
        "ModelRequestRecovery",
        lambda **kw: ModelRequestRecovery(sleep=no_sleep, **kw),
    )
    chat = SimpleNamespace(
        status="active",
        extra={},
        metadata={
            "composer_preferences": normalize_composer_preferences(
                {"llm_id": "cairnly-coding"}
            ).model_dump(mode="json")
        },
    )

    async def update(*args, **kwargs):
        if "composer_preferences" in kwargs:
            chat.metadata["composer_preferences"] = kwargs["composer_preferences"].model_dump(
                mode="json"
            )
        return chat

    service = SimpleNamespace(get_chat=AsyncMock(return_value=chat), update_chat=update)
    store = RecoveryStore(tmp_path)
    writes = []
    compression_enabled = upload != "json"
    compression = GatewayGzipPolicy()
    # No support learned up front: the first full body is kept all the same.
    delta = GatewayDeltaPolicy(enabled=upload == "delta")
    if compression_enabled:
        compression.update(
            {
                "cairnly_capabilities": {
                    "request_gzip": {
                        "max_encoded_bytes": 16000000,
                        "max_decoded_bytes": 64000000,
                    }
                }
            },
            ttl_seconds=300,
        )
    async with (
        httpx.AsyncClient(trust_env=False) as control,
        make_gateway_http_client(
            gateway_url=proxy_url, compression=compression, delta=delta, sleep=no_sleep
        ) as client,
    ):
        (
            await control.post(
                proxy_url + "/control",
                json={
                    "request_gzip_advertise": compression_enabled,
                    "request_delta_advertise": upload == "delta",
                    "phase": phase,
                    "kind": (
                        "server" if kind in {"after_tool", "recover"} else
                        "invalid_content" if kind == "invalid_content_recover" else kind
                    ),
                    "tool_first": kind == "after_tool",
                    "fail_count": 2 if recovers else 99,
                },
            )
        ).raise_for_status()
        sdk = AsyncOpenAI(
            base_url=proxy_url + "/llm/v1",
            api_key="synthetic-runtime-key",
            http_client=client,
            max_retries=0,
        )
        agent = ChatAgent(
            chat_id=seeded.chat_id,
            services=ChatServices(
                chat_store=MagicMock(),
                chat_service=service,
                workspace_store=MagicMock(),
                workspace_registry=MagicMock(),
                message_store=seeded.message_store,
                chat_meta_store=seeded.meta_store,
                auth=MagicMock(),
                gateway_url=proxy_url,
                session_factory=seeded.session_factory,
                recovery_store=store,
                recovery_owner="test-runtime",
            ),
        )

        async def build(self):
            selected = chat.metadata["composer_preferences"]["llm_id"]
            model = StreamingOpenAIChatModel(selected, provider=OpenAIProvider(openai_client=sdk))
            self.workspace_id = seeded.workspace_id
            self._user_id = "user1"
            self._composer_prefs = normalize_composer_preferences(
                chat.metadata["composer_preferences"]
            )
            self._llm_id = selected
            self._llm_is_user_configured = False
            self.workspace = SimpleNamespace(
                get_tool_ui_info=lambda _: None,
                llm_registry=SimpleNamespace(
                    is_available_fallback=AsyncMock(return_value=True),
                    list_models=AsyncMock(
                        return_value=[{"id": "cairnly-work", "supports_reasoning": False}]
                    ),
                ),
            )
            self._harness_mode = "edit"
            self._agent = Agent(model)

            @self._agent.tool_plain
            def save() -> str:
                writes.append("saved")
                return "file saved once"

            self._model = model
            self._backend = object()
            self._permissions = []
            self._context_window = 200_000
            self._capabilities = []

        agent._build = build.__get__(agent, ChatAgent)

        async def run_turn():
            return [event async for event in agent.run_turn(prompt="Synthetic test request " * 5000)]

        # Capabilities publish their status (a rate-limit wait) into the turn's
        # stream, which run_prompt binds in the Runtime; stand in for it.
        published: list[dict] = []

        class TurnStream:
            async def publish(self, event):
                published.append(event.to_wire())

        token = bind_turn_stream(TurnStream())
        try:
            events = await asyncio.wait_for(run_turn(), timeout=45)
        finally:
            reset_turn_stream(token)
        observed = (await control.get(proxy_url + "/state")).json()
        calls = observed["calls"]
        assert observed["wire_conversations"] == [
            hashlib.sha256(seeded.chat_id.encode()).hexdigest()[:32]
        ] * len(calls)
        if upload == "delta":
            # Full bodies are gzipped as before; envelopes carry the new messages
            # only. Only the first request (and its retries, which resend the
            # prepared bytes) asks to be kept: its answer advertises cache v2.
            deltas = observed["wire_deltas"]
            assert set(deltas) <= {"base", "v1", "none"}
            asked = next((i for i, mode in enumerate(deltas) if mode != "base"), len(deltas))
            assert asked > 0 and "base" not in deltas[asked:]
            assert observed["wire_encodings"] == [
                "identity" if mode == "v1" else "gzip" for mode in observed["wire_deltas"]
            ]
            # A step after a successful response, or any later request after
            # one that failed mid-stream (its 200 confirmed the base), reuses it.
            assert ("v1" in observed["wire_deltas"]) is (
                kind == "after_tool" or (phase == "stream" and len(calls) > 1)
            )
        else:
            assert observed["wire_deltas"] == ["none"] * len(calls)
            assert observed["wire_encodings"] == [
                "gzip" if compression_enabled else "identity"
            ] * len(calls)
    source_calls = [call for call in calls if call["model"] == "cairnly-coding"]
    assert len(source_calls) == attempts
    assert sum(call["model"] == "cairnly-work" for call in calls) == int(switch)
    assert any(event.get("status") == "switching_model" for event in events) is switch
    assert sum(event.get("status") == "waiting_for_rate_limit" for event in published) == (
        2 if rate_limited else 0
    )
    assert chat.metadata["composer_preferences"]["llm_id"] == (
        "cairnly-work" if switch else "cairnly-coding"
    )
    assert any(event.get("type") == "error" for event in events) is (
        not switch and not recovers
    )
    history = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    if switch or recovers:
        assert "Recovered successfully" in repr(history)
        assert "discard partial" not in repr(history)
        assert sum(line.get("kind") == "model_switch" for line in history) == int(switch)
    replayed = source_calls[1:] if kind == "after_tool" else source_calls
    assert all(call["messages"] == replayed[0]["messages"] for call in replayed)
    if not switch and not recovers:
        error = next(event for event in events if event.get("type") == "error")
        expected = {
            "auth": "authentication_error",
            "permission": "permission_error",
            "budget": "budget_exceeded",
            "policy": "content_policy_violation",
            "policy_prompt": "content_policy_violation",
            "policy_safety": "content_policy_violation",
            "guardrail": "guardrail_blocked",
            "config": "model_config_error",
        }
        assert error_body_type(error["error_body"]) == expected[kind]
    assert writes == (["saved"] if kind == "after_tool" else [])
    if kind == "after_tool":
        assert "file saved once" in repr(calls[-1]["messages"])


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_count,attempts", [(2, 3), (99, 5)])
async def test_malformed_nonstream_completion_uses_bounded_runtime_recovery(proxy_url, fail_count, attempts):
    """A broken 200 must reach the agent as retryable HTTP, not UnexpectedModelBehavior."""
    import httpx2
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.models import ModelRequestParameters
    from pydantic_ai.models.openai import OpenAIChatModel

    async def no_sleep(_):
        pass

    async with (
        httpx.AsyncClient(trust_env=False) as control,
        make_gateway_http_client(gateway_url=proxy_url, sleep=no_sleep) as client,
    ):
        (await control.post(proxy_url + "/control", json={"fail_count": fail_count})).raise_for_status()
        sdk = AsyncOpenAI(
            base_url=proxy_url + "/llm/v1", api_key="synthetic-runtime-key",
            http_client=client, max_retries=0,
        )
        model = OpenAIChatModel("cairnly-coding", provider=OpenAIProvider(openai_client=sdk))

        async def run():
            # Agent.run() in Pydantic AI 2.57 drains a stream. Exercise the
            # actual non-streaming model path used by completion callers here.
            return await model.request(
                [ModelRequest(parts=[UserPromptPart("Synthetic request")])],
                None, ModelRequestParameters(),
            )

        if fail_count == 2:
            assert (await run()).parts[0].content == "Recovered successfully"
        else:
            with pytest.raises((ModelHTTPError, httpx2.HTTPStatusError)) as caught:
                await run()
            error = caught.value
            if isinstance(error, ModelHTTPError):
                assert error.status_code == 502
                assert error_body_type(error.body) == "invalid_model_output"
            else:
                assert error.response.status_code == 502
                assert error.response.headers["x-cairnly-error-type"] == "invalid_model_output"
        calls = (await control.get(proxy_url + "/state")).json()["calls"]
        assert len(calls) == attempts
        assert all(call["stream"] is False for call in calls)
        assert all(call["messages"] == calls[0]["messages"] for call in calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["headers", "stream"])
async def test_proxy_context_overflow_reaches_runtime_compaction_classifier(proxy_url, phase):
    from cairnly_sdk.client.event_translator import StreamEventTranslator

    async with httpx.AsyncClient(trust_env=False) as control, make_llm_http_client() as client:
        await control.post(proxy_url + "/control", json={"phase": phase, "kind": "context"})
        sdk = AsyncOpenAI(
            base_url=proxy_url + "/v1", api_key="synthetic", http_client=client, max_retries=0
        )
        model = StreamingOpenAIChatModel(
            "cairnly-coding", provider=OpenAIProvider(openai_client=sdk)
        )
        events = [
            event
            async for event in StreamEventTranslator("test").stream(
                stream_events(Agent(model),
                    "Synthetic long context", capabilities=[ModelRequestRecovery()]
                )
            )
        ]
        calls = (await control.get(proxy_url + "/state")).json()["calls"]
    error = next(event for event in events if event["type"] == "error")
    assert error["status_code"] == 400
    assert error_body_type(error["error_body"]) == "context_length_exceeded"
    assert classify_stream_error(error).value == "compact"
    assert len(calls) == 1
