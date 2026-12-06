"""The official ACP agent registry: which agents exist and how to launch each.

The Agent Client Protocol project publishes the agents it lists, with a
pinned version and how each is distributed (an npm package, a uv package, or
a binary per platform), at :data:`ACP_REGISTRY_URL`. T3 Code offers the same
list; this reads it the same way: fetched at runtime, kept on disk for when
the network is away, and reused for a few minutes in memory. An entry that
does not validate is dropped on its own; the rest still load.
"""

from __future__ import annotations

import asyncio
import json
import os
import platform
import re
import time
from pathlib import Path
from typing import Literal, cast

import structlog
from pydantic import BaseModel, Field, ValidationError, field_validator
from cairnly_sdk.core.errors import describe_exception

from local_runtime.network.http import make_http_client

logger = structlog.get_logger(__name__)

ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
REGISTRY_MAX_BYTES = 1024 * 1024
REGISTRY_MAX_AGENTS = 512
REGISTRY_MEMORY_SECONDS = 300.0
REGISTRY_TIMEOUT_SECONDS = 30.0

_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
# The version becomes a directory name.
_VERSION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$")
# Packages must pin an exact version, so a launch never resolves "latest".
_NPM_SPEC = re.compile(r"^(@[a-z0-9][\w.-]*/)?[a-z0-9][\w.-]*@[0-9][\w.+-]*$", re.IGNORECASE)
_UV_SPEC = re.compile(r"^[A-Za-z0-9][\w.-]*(\[[\w,.-]+\])?(==|@)[0-9][\w.+!-]*$")

PlatformTarget = Literal[
    "darwin-aarch64",
    "darwin-x86_64",
    "linux-aarch64",
    "linux-x86_64",
    "windows-aarch64",
    "windows-x86_64",
]
DistributionKind = Literal["binary", "npx", "uvx"]


def _https(value: str | None) -> str | None:
    if value is None:
        return None
    if not value.startswith("https://") or "@" in value.split("/", 3)[2]:
        raise ValueError("must be an https URL without credentials")
    return value


class BinaryTarget(BaseModel):
    archive: str
    cmd: str = Field(min_length=1, max_length=256)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(default_factory=dict)
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{64}$")

    _archive = field_validator("archive")(lambda cls, value: _https(value))


class PackageDistribution(BaseModel):
    package: str = Field(min_length=1, max_length=256)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(default_factory=dict)


class Distribution(BaseModel):
    binary: dict[str, BinaryTarget] | None = None
    npx: PackageDistribution | None = None
    uvx: PackageDistribution | None = None

    @field_validator("npx")
    @classmethod
    def _pinned_npm(cls, value: PackageDistribution | None) -> PackageDistribution | None:
        if value is not None and not _NPM_SPEC.match(value.package):
            raise ValueError("npx package must pin an exact version (name@1.2.3)")
        return value

    @field_validator("uvx")
    @classmethod
    def _pinned_uv(cls, value: PackageDistribution | None) -> PackageDistribution | None:
        if value is not None and not _UV_SPEC.match(value.package):
            raise ValueError("uvx package must pin an exact version (name==1.2.3 or name@1.2.3)")
        return value


class RegistryAgent(BaseModel):
    """One agent as the registry lists it."""

    id: str
    name: str = Field(min_length=1, max_length=160)
    version: str
    description: str = Field(default="", max_length=1024)
    authors: list[str] = Field(default_factory=list, max_length=16)
    license: str | None = None
    website: str | None = None
    repository: str | None = None
    icon: str | None = None
    distribution: Distribution

    @field_validator("id")
    @classmethod
    def _id(cls, value: str) -> str:
        if not _ID.match(value):
            raise ValueError("invalid agent id")
        return value

    @field_validator("version")
    @classmethod
    def _version(cls, value: str) -> str:
        if not _VERSION.match(value):
            raise ValueError("invalid version")
        return value

    _urls = field_validator("website", "repository", "icon")(lambda cls, value: _https(value))


def platform_target() -> PlatformTarget | None:
    """This machine as the registry names platforms."""
    system = {"Darwin": "darwin", "Linux": "linux", "Windows": "windows"}.get(platform.system())
    machine = platform.machine().lower()
    arch = {"arm64": "aarch64", "aarch64": "aarch64", "x86_64": "x86_64", "amd64": "x86_64"}.get(
        machine
    )
    if system is None or arch is None:
        return None
    return cast(PlatformTarget, f"{system}-{arch}")


def binary_for_this_platform(agent: RegistryAgent) -> BinaryTarget | None:
    binaries = agent.distribution.binary or {}
    target = platform_target()
    if target is None:
        return None
    # Windows on Arm runs x86_64 builds.
    fallback = "windows-x86_64" if target == "windows-aarch64" else None
    return binaries.get(target) or (binaries.get(fallback) if fallback else None)


def distribution_kind(agent: RegistryAgent) -> DistributionKind | None:
    """How this machine would run the agent: a binary first, as T3 Code prefers."""
    if binary_for_this_platform(agent) is not None:
        return "binary"
    if agent.distribution.npx is not None:
        return "npx"
    if agent.distribution.uvx is not None:
        return "uvx"
    return None


def parse_registry(text: str) -> list[RegistryAgent]:
    payload = json.loads(text)
    if not isinstance(payload, dict) or not isinstance(payload.get("agents"), list):
        raise ValueError("The ACP registry has no agent list")
    agents = []
    for raw in payload["agents"][:REGISTRY_MAX_AGENTS]:
        try:
            agents.append(RegistryAgent.model_validate(raw))
        except ValidationError as error:
            logger.warning(
                "acp_registry_agent_skipped",
                agent=raw.get("id") if isinstance(raw, dict) else None,
                error=str(error).splitlines()[0],
            )
    return agents


class AcpRegistryCatalog:
    """The registry's agents, from the network, memory, or the disk copy."""

    def __init__(self, cache_dir: Path, *, url: str = ACP_REGISTRY_URL) -> None:
        self.cache_file = cache_dir / "registry.json"
        self.url = url
        self._agents: list[RegistryAgent] | None = None
        self._fetched_at = 0.0
        self._lock = asyncio.Lock()

    async def agents(self, *, refresh: bool = False) -> list[RegistryAgent]:
        async with self._lock:
            fresh = time.monotonic() - self._fetched_at < REGISTRY_MEMORY_SECONDS
            if self._agents is not None and fresh and not refresh:
                return self._agents
            try:
                text = await self._fetch()
                agents = parse_registry(text)
                await asyncio.to_thread(self._store, text)
            except Exception as error:
                cached = await asyncio.to_thread(self._load)
                if cached is None:
                    raise RuntimeError(
                        f"The ACP registry is unavailable: {describe_exception(error)}"
                    ) from error
                logger.info("acp_registry_offline", error=describe_exception(error))
                agents = cached
            self._agents, self._fetched_at = agents, time.monotonic()
            return agents

    async def agent(self, agent_id: str) -> RegistryAgent | None:
        """An agent by id, from the disk copy when the network is away."""
        if self._agents is None:
            cached = await asyncio.to_thread(self._load)
            if cached is not None and any(agent.id == agent_id for agent in cached):
                self._agents = cached
        agents = self._agents or await self.agents()
        return next((agent for agent in agents if agent.id == agent_id), None)

    def cached_agent(self, agent_id: str) -> RegistryAgent | None:
        """An agent from what is already known, without any I/O but a disk read."""
        agents = self._agents if self._agents is not None else self._load()
        return next((agent for agent in agents or [] if agent.id == agent_id), None)

    async def _fetch(self) -> str:
        async with make_http_client(timeout=REGISTRY_TIMEOUT_SECONDS) as client:
            async with client.stream("GET", self.url) as response:
                response.raise_for_status()
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > REGISTRY_MAX_BYTES:
                        raise ValueError("The ACP registry is larger than expected")
        return body.decode("utf-8")

    def _store(self, text: str) -> None:
        self.cache_file.parent.mkdir(parents=True, exist_ok=True)
        partial = self.cache_file.with_suffix(".json.partial")
        partial.write_text(text, encoding="utf-8")
        os.replace(partial, self.cache_file)

    def _load(self) -> list[RegistryAgent] | None:
        try:
            return parse_registry(self.cache_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
