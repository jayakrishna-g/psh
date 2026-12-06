"""Settings › Agents: the ACP registry, installs, and the user's own agents."""

from __future__ import annotations

import hashlib
import io
import json
import sys
import tarfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.acp.agents_router import AgentInput, list_agents, list_registry, put_agent
from local_runtime.acp.catalog import (
    AcpRegistryCatalog,
    BinaryTarget,
    Distribution,
    RegistryAgent,
    parse_registry,
    platform_target,
)
from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.installer import AgentInstaller, AgentInstallError
from local_runtime.acp.library import AgentSetting
from local_runtime.acp.registry import HarnessRegistry

AGENT = Path(__file__).parent / "fixtures/sdk_agent.py"


def registry_text(*agents: dict) -> str:
    return json.dumps({"version": "1.0.0", "agents": list(agents)})


def entry(agent_id: str, **distribution: dict) -> dict:
    return {
        "id": agent_id,
        "name": agent_id.title(),
        "version": "1.0.0",
        "description": f"The {agent_id} agent.",
        "distribution": distribution,
    }


def test_an_entry_that_does_not_validate_is_dropped_alone():
    agents = parse_registry(
        registry_text(
            entry("pinned", npx={"package": "@scope/agent@1.2.3", "args": ["--acp"]}),
            entry("uv-at", uvx={"package": "agent-acp@0.1.0"}),
            # A launch must never resolve "latest".
            entry("floating", npx={"package": "agent"}),
            {**entry("bad id", npx={"package": "a@1.0.0"})},
            {**entry("http-icon", npx={"package": "a@1.0.0"}), "icon": "http://example.test/i.svg"},
        )
    )
    assert [agent.id for agent in agents] == ["pinned", "uv-at"]


@pytest.mark.asyncio
async def test_the_disk_copy_answers_while_the_registry_is_unreachable(tmp_path: Path):
    catalog = AcpRegistryCatalog(tmp_path, url="http://127.0.0.1:9/registry.json")
    with pytest.raises(RuntimeError, match="unavailable"):
        await catalog.agents()
    (tmp_path / "registry.json").write_text(
        registry_text(entry("cached", npx={"package": "a@1.0.0"}))
    )
    assert [agent.id for agent in await catalog.agents(refresh=True)] == ["cached"]


@pytest.fixture
def served(tmp_path: Path):
    """A local HTTP server for downloads."""
    root = tmp_path / "served"
    root.mkdir()
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=str(root))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield root, f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()


def tarball(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            bundle.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def binary_agent(url: str, sha256: str | None) -> RegistryAgent:
    # Built without validation: the registry requires https, the test serves loopback http.
    target = BinaryTarget.model_construct(
        archive=url, cmd="./bin/agent", args=["acp"], env={}, sha256=sha256
    )
    return RegistryAgent.model_construct(
        id="boxed",
        name="Boxed",
        version="1.0.0",
        description="",
        authors=[],
        distribution=Distribution.model_construct(
            binary={str(platform_target()): target}, npx=None, uvx=None
        ),
    )


@pytest.mark.asyncio
async def test_a_binary_agent_is_downloaded_checked_and_unpacked(served, tmp_path: Path):
    root, base = served
    archive = tarball({"bin/agent": b"#!/bin/sh\necho agent\n", "README": b"hi"})
    (root / "agent.tar.gz").write_bytes(archive)
    installer = AgentInstaller(tmp_path / "agents")
    agent = binary_agent(f"{base}/agent.tar.gz", hashlib.sha256(archive).hexdigest())
    launch = await installer.install(agent)
    command = Path(launch.command)
    assert command.read_bytes().startswith(b"#!/bin/sh") and command.stat().st_mode & 0o111
    assert launch.args == ("acp",)
    assert installer.installed(agent) == launch

    with pytest.raises(AgentInstallError, match="checksum"):
        await AgentInstaller(tmp_path / "other").install(
            binary_agent(f"{base}/agent.tar.gz", "0" * 64)
        )


@pytest.mark.asyncio
async def test_an_archive_with_paths_outside_its_folder_is_refused(served, tmp_path: Path):
    root, base = served
    (root / "evil.tar.gz").write_bytes(tarball({"../escape": b"x", "bin/agent": b"x"}))
    with pytest.raises(AgentInstallError, match="unsafe"):
        await AgentInstaller(tmp_path / "agents").install(binary_agent(f"{base}/evil.tar.gz", None))
    assert not (tmp_path / "escape").exists()


@pytest.fixture
def registry(tmp_path: Path) -> HarnessRegistry:
    harnesses = HarnessRegistry(data_dir=tmp_path / "data")
    assert harnesses.library is not None
    (harnesses.library.catalog.cache_file.parent).mkdir(parents=True)
    harnesses.library.catalog.cache_file.write_text(
        registry_text(
            entry("claude-acp", npx={"package": "@agentclientprotocol/claude-agent-acp@0.99.0"}),
            {
                **entry("qoder", npx={"package": "@qoder-ai/qodercli@0.2.14"}),
                "icon": "https://cdn.agentclientprotocol.com/registry/v1/latest/qoder.svg",
            },
        )
    )
    return harnesses


@pytest.mark.asyncio
async def test_a_users_local_agent_is_offered_and_runs(registry: HarnessRegistry, tmp_path: Path):
    assert registry.library is not None
    registry.library.put(
        "mine",
        AgentSetting(source="local", label="My agent", command=sys.executable, args=[str(AGENT)]),
    )
    offered = {choice.id: choice for choice in registry.list()}
    assert offered["mine"].label == "My agent" and offered["mine"].available
    check = await registry.check("mine", cwd=tmp_path)
    assert check.ready and check.agent_name == "sdk-test-agent"

    registry.library.put("mine", AgentSetting(source="local", command="no-such-agent"))
    check = await registry.check("mine", cwd=tmp_path)
    assert not check.ready and "not installed" in (check.error or "")


@pytest.mark.asyncio
async def test_a_registry_agent_waits_for_its_install(registry: HarnessRegistry):
    manager = SimpleNamespace(harnesses=registry)
    added = await put_agent(
        "claude-acp", AgentInput(source="registry", agent_id="claude-acp"), manager
    )
    assert (added.status, added.distribution, added.label) == (
        "not_installed",
        "npx",
        "Claude-Acp",
    )
    offered = {choice.id: choice for choice in registry.list()}
    assert not offered["claude-acp"].available
    assert "install" in (offered["claude-acp"].reason or "")

    listed = {agent.id: agent for agent in await list_registry(manager)}
    assert listed["claude-acp"].added
    # Qoder is a registry agent like any other: nothing built in claims it.
    assert not listed["qoder"].added
    # Native agents (Codex) are always listed, off until turned on.
    listed = await list_agents(manager)
    assert [agent.id for agent in listed if agent.source != "native"] == ["claude-acp"]


@pytest.mark.asyncio
async def test_a_runtime_configured_agent_wears_its_registry_entry_and_can_be_turned_off(
    tmp_path: Path,
):
    harnesses = HarnessRegistry(
        {"qoder": AcpHarnessConfig(name="qoder", command=sys.executable, args=(str(AGENT),))},
        data_dir=tmp_path / "data",
    )
    assert harnesses.library is not None
    harnesses.library.catalog.cache_file.parent.mkdir(parents=True)
    harnesses.library.catalog.cache_file.write_text(
        registry_text(
            {
                **entry("qoder", npx={"package": "@qoder-ai/qodercli@0.2.14"}),
                "name": "Qoder CLI",
                "icon": "https://cdn.agentclientprotocol.com/registry/v1/latest/qoder.svg",
            }
        )
    )
    manager = SimpleNamespace(harnesses=harnesses)
    configured = {agent.id: agent for agent in await list_agents(manager)}["qoder"]
    assert (configured.source, configured.label, configured.status) == (
        "runtime",
        "Qoder CLI",
        "ready",
    )
    assert (
        configured.icon
        and {agent.id: agent for agent in await list_registry(manager)}["qoder"].added
    )
    await put_agent("qoder", AgentInput(source="runtime", enabled=False), manager)
    assert "qoder" not in {choice.id for choice in harnesses.list()}


@pytest.mark.asyncio
async def test_agent_ids_follow_the_composers_rules(registry: HarnessRegistry):
    from fastapi import HTTPException

    manager = SimpleNamespace(harnesses=registry)
    for bad in ("cairnly", "Bad", "1st"):
        with pytest.raises(HTTPException):
            await put_agent(bad, AgentInput(source="local", command="x"), manager)
    with pytest.raises(HTTPException):
        await put_agent("unknown", AgentInput(source="registry", agent_id="unknown"), manager)


@pytest.mark.asyncio
async def test_an_agent_that_needs_signing_in_offers_its_methods_and_signs_in(tmp_path: Path):
    harnesses = HarnessRegistry(
        {
            "needy": AcpHarnessConfig(
                name="needy", command=sys.executable, args=(str(AGENT),), env={"ACP_TEST_AUTH": "1"}
            )
        }
    )
    check = await harnesses.check("needy", cwd=tmp_path)
    assert not check.ready and check.needs_sign_in
    methods = {method.id: method for method in check.auth_methods}
    assert methods["browser-login"].type == "agent"
    # A terminal method runs the agent's own executable with its arguments.
    terminal = methods["cli-login"]
    assert terminal.type == "terminal"
    assert terminal.command == f"LOGIN_MODE=device {sys.executable} --login 'my account'"
    key = methods["api-key"]
    assert (key.type, [var.name for var in key.vars], key.link) == (
        "env_var",
        ["TEST_API_KEY"],
        "https://example.test/keys",
    )
    # Signing in with an agent method, then the check passes.
    signed_in = await harnesses.check("needy", cwd=tmp_path, sign_in_with="browser-login")
    assert signed_in.ready
