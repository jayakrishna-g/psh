"""Real HTTP through Runtime transport, proxy and provider."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import httpx2
import pytest
from local_runtime.gateway.llm import StreamingOpenAIChatModel, make_gateway_http_client
from local_runtime.gateway.request_gzip import GatewayGzipPolicy
from local_runtime.harness.usage import usage_payload_from_obj
from local_runtime.network.http import shutdown_runtime_transport
from openai import AsyncOpenAI
from pydantic_ai import Agent
from pydantic_ai.providers.openai import OpenAIProvider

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
async def runtime_pool():
    await shutdown_runtime_transport()
    yield
    await shutdown_runtime_transport()


@pytest.fixture(scope="module")
def fidelity_proxy(tmp_path_factory):
    proxy = Path(_PROXY_DIR)
    python = proxy / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    assert python.exists(), f"Prepare {proxy} with uv sync --locked"
    temp = tmp_path_factory.mktemp("proxy-fidelity")
    port_file = temp / "port"
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("CAIRNLY_", "RUNTIME_", "POSTHOG_", "OTEL_", "LLM_", "STREAM_"))}
    env.update(LOAD_INFRA_ENV="0", PYTHONPATH=os.pathsep.join(filter(None, [str(proxy), _PROXY_PYTHONPATH])),
               LITELLM_LOCAL_MODEL_COST_MAP="True", CAIRNLY_MESH_SECRET="fixture-mesh",
               CAIRNLY_DATA_DIR=str(temp / "data"))
    with (temp / "proxy.log").open("w") as log:
        process = subprocess.Popen([str(python), str(proxy / "tests/fidelity_bridge_server.py"), str(port_file)],
                                   cwd=proxy, env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            with httpx2.Client(trust_env=False, timeout=0.5) as client:
                deadline = time.monotonic() + 180
                while time.monotonic() < deadline:
                    assert process.poll() is None, (temp / "proxy.log").read_text()
                    if port_file.exists():
                        url = "http://127.0.0.1:" + port_file.read_text()
                        try:
                            if client.get(url + "/health").status_code == 200:
                                break
                        except httpx2.TransportError:
                            pass
                    time.sleep(0.05)
                else:
                    pytest.fail("Proxy fixture did not start: " + (temp / "proxy.log").read_text())
            yield url
        finally:
            process.terminate()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def gzip_policy(enabled):
    policy = GatewayGzipPolicy()
    if enabled:
        policy.update({"cairnly_capabilities": {"request_gzip": {
            "max_encoded_bytes": 16000000, "max_decoded_bytes": 64000000,
        }}}, ttl_seconds=300)
    return policy


# Exercise the production transport's 64 KiB compression threshold.
PROMPT = "Synthetic fidelity request " * 3000


@pytest.mark.asyncio
@pytest.mark.parametrize("compression", [False, True], ids=["json", "gzip"])
@pytest.mark.parametrize("n", [1, 3, 4])
async def test_runtime_transport_receives_every_choice_and_provider_usage(fidelity_proxy, compression, n):
    async with make_gateway_http_client(gateway_url=fidelity_proxy, compression=gzip_policy(compression)) as client:
        sdk = AsyncOpenAI(base_url=fidelity_proxy + "/llm/v1", api_key="fixture-runtime", http_client=client,
                         max_retries=0)
        stream = await sdk.chat.completions.create(
            model="fixture", messages=[{"role": "user", "content": PROMPT}], n=n, stream=True,
        )
        async with stream:
            chunks = [chunk async for chunk in stream]
    text, finished = {}, {}
    for chunk in chunks:
        assert not getattr(chunk, "cairnly_error", None)
        for choice in chunk.choices:
            text[choice.index] = text.get(choice.index, "") + (choice.delta.content or "")
            if choice.finish_reason:
                finished[choice.index] = choice.finish_reason
    assert text == {index: f"answer-{index}" + ("-tail" if index == 0 else "") for index in range(n)}
    assert finished == dict.fromkeys(range(n), "stop")
    assert chunks[-1].choices == []
    usage = chunks[-1].usage
    assert (usage.prompt_tokens, usage.completion_tokens, usage.total_tokens) == (1000, 20, 1020)
    assert usage.prompt_tokens_details.cached_tokens == 600
    assert usage.prompt_tokens_details.cache_write_tokens == 100
    async with httpx2.AsyncClient(trust_env=False) as control:
        state = (await control.get(fidelity_proxy + "/state")).json()
    assert state["calls"][-1]["n"] == n
    assert state["wire_encodings"][-1] == ("gzip" if compression else "identity")


@pytest.mark.asyncio
@pytest.mark.parametrize("compression", [False, True], ids=["json", "gzip"])
async def test_runtime_agent_keeps_provider_totals_and_cache_counts(fidelity_proxy, compression):
    async with make_gateway_http_client(gateway_url=fidelity_proxy, compression=gzip_policy(compression)) as client:
        sdk = AsyncOpenAI(base_url=fidelity_proxy + "/llm/v1", api_key="fixture-runtime", http_client=client,
                         max_retries=0)
        model = StreamingOpenAIChatModel("fixture", provider=OpenAIProvider(openai_client=sdk))
        agent = Agent(model)
        result = await agent.run(PROMPT)
    assert result.output == "answer-0-tail"
    usage = result.usage
    assert (usage.input_tokens, usage.output_tokens) == (1000, 20)
    assert (usage.cache_read_tokens, usage.cache_write_tokens) == (600, 100)
    assert usage.details["reasoning_tokens"] == 12
    wire_usage = usage_payload_from_obj(usage)
    assert wire_usage == {"input_tokens": 1000, "output_tokens": 20, "total_tokens": 1020,
                          "cache_read_tokens": 600, "cache_write_tokens": 100}
    async with httpx2.AsyncClient(trust_env=False) as control:
        state = (await control.get(fidelity_proxy + "/state")).json()
    assert state["wire_encodings"][-1] == ("gzip" if compression else "identity")


@pytest.mark.asyncio
async def test_nonstream_completion_keeps_provider_usage(fidelity_proxy):
    async with make_gateway_http_client(gateway_url=fidelity_proxy) as client:
        sdk = AsyncOpenAI(base_url=fidelity_proxy + "/llm/v1", api_key="fixture-runtime", http_client=client,
                         max_retries=0)
        response = await sdk.chat.completions.create(
            model="fixture", messages=[{"role": "user", "content": "answer"}],
        )
    assert response.choices[0].message.content == "answer-0-tail"
    assert response.usage.prompt_tokens == 1000
    assert response.usage.prompt_tokens_details.cache_write_tokens == 100
