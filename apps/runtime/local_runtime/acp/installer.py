"""Install a registry agent where the runtime can launch it without a network.

Like T3 Code: a binary is downloaded for this platform (checked against the
registry's SHA-256 when it gives one) and unpacked; an npm or uv package is
installed into its own folder with the user's `npm` or `uv`, so a launch never
resolves a package again. Everything lives under
``<data>/acp/agents/<id>/<version>/``; a version never overwrites another.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import stat
import tarfile
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from local_runtime.acp.catalog import (
    BinaryTarget,
    RegistryAgent,
    binary_for_this_platform,
    distribution_kind,
    platform_target,
)
from local_runtime.network.http import make_http_client

DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024
DOWNLOAD_TIMEOUT_SECONDS = 20 * 60
INSTALL_TIMEOUT_SECONDS = 10 * 60


class AgentInstallError(RuntimeError):
    """Why an agent could not be installed, in words for the user."""


@dataclass(frozen=True)
class AgentLaunch:
    command: str
    args: tuple[str, ...]
    env: dict[str, str]


def _runner(name: str) -> str | None:
    return shutil.which(name)


def runner_missing(agent: RegistryAgent) -> str | None:
    """What this machine lacks to install the agent, if anything."""
    kind = distribution_kind(agent)
    if kind is None:
        return "No build of this agent for this computer"
    if kind == "npx" and _runner("npm") is None:
        return "Needs Node.js (npm) on this computer"
    if kind == "uvx" and _runner("uv") is None:
        return "Needs uv on this computer"
    return None


class AgentInstaller:
    def __init__(self, root: Path) -> None:
        self.root = root
        self._locks: dict[str, asyncio.Lock] = {}

    def _home(self, agent: RegistryAgent) -> Path:
        return self.root / agent.id / agent.version

    def _receipt(self, agent: RegistryAgent) -> Path:
        return self._home(agent) / "launch.json"

    def installed(self, agent: RegistryAgent) -> AgentLaunch | None:
        """The launch of an installed agent, if this version is installed and present."""
        try:
            data = json.loads(self._receipt(agent).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        command = data.get("command")
        if not isinstance(command, str) or not Path(command).is_file():
            return None
        return AgentLaunch(
            command=command,
            args=tuple(data.get("args") or ()),
            env=dict(data.get("env") or {}),
        )

    async def install(self, agent: RegistryAgent) -> AgentLaunch:
        async with self._locks.setdefault(f"{agent.id}@{agent.version}", asyncio.Lock()):
            if (launch := self.installed(agent)) is not None:
                return launch
            if (missing := runner_missing(agent)) is not None:
                raise AgentInstallError(missing)
            kind = distribution_kind(agent)
            home = self._home(agent)
            home.mkdir(parents=True, exist_ok=True)
            if kind == "binary":
                target = binary_for_this_platform(agent)
                assert target is not None
                launch = await self._install_binary(home, target)
            elif kind == "npx":
                assert agent.distribution.npx is not None
                package = agent.distribution.npx
                launch = AgentLaunch(
                    command=await self._install_npm(home / "npm", package.package),
                    args=tuple(package.args),
                    env=dict(package.env),
                )
            else:
                assert agent.distribution.uvx is not None
                package = agent.distribution.uvx
                launch = AgentLaunch(
                    command=await self._install_uv(home / "python", package.package, agent.id),
                    args=tuple(package.args),
                    env=dict(package.env),
                )
            self._receipt(agent).write_text(
                json.dumps(
                    {"command": launch.command, "args": list(launch.args), "env": launch.env}
                ),
                encoding="utf-8",
            )
            return launch

    async def _install_binary(self, home: Path, target: BinaryTarget) -> AgentLaunch:
        destination = home / str(platform_target())
        with tempfile.TemporaryDirectory(dir=home) as scratch:
            archive = Path(scratch) / PurePosixPath(target.archive).name
            await self._download(target.archive, archive, target.sha256)
            unpacked = Path(scratch) / "unpacked"
            unpacked.mkdir()
            await asyncio.to_thread(_unpack, archive, unpacked)
            command = (unpacked / target.cmd).resolve()
            if not command.is_relative_to(unpacked.resolve()) or not command.is_file():
                raise AgentInstallError(f"The download has no {target.cmd}")
            command.chmod(command.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            if destination.exists():
                shutil.rmtree(destination)
            os.replace(unpacked, destination)
        return AgentLaunch(
            command=str((destination / target.cmd).resolve()),
            args=tuple(target.args),
            env=dict(target.env),
        )

    async def _download(self, url: str, path: Path, sha256: str | None) -> None:
        digest = hashlib.sha256()
        size = 0
        async with make_http_client(
            timeout=DOWNLOAD_TIMEOUT_SECONDS, follow_redirects=True
        ) as client:
            async with client.stream("GET", url) as response:
                if response.status_code >= 400:
                    raise AgentInstallError(f"Download failed: HTTP {response.status_code}")
                with path.open("wb") as file:
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > DOWNLOAD_MAX_BYTES:
                            raise AgentInstallError("The download is larger than 1 GB")
                        digest.update(chunk)
                        file.write(chunk)
        if sha256 is not None and digest.hexdigest().lower() != sha256.lower():
            raise AgentInstallError("The download does not match the registry's checksum")

    async def _run(self, *command: str, env: dict[str, str] | None = None) -> str:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env={**os.environ, **(env or {})},
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), INSTALL_TIMEOUT_SECONDS)
        except TimeoutError:
            process.kill()
            raise AgentInstallError("The install took too long") from None
        text = output.decode(errors="replace")
        if process.returncode != 0:
            raise AgentInstallError(
                text.strip().splitlines()[-1] if text.strip() else "Install failed"
            )
        return text

    async def _install_npm(self, prefix: str | Path, spec: str) -> str:
        prefix = Path(prefix)
        await self._run(
            _runner("npm") or "npm", "install", "--global", "--prefix", str(prefix), spec
        )
        name = spec.rsplit("@", 1)[0]
        manifest = prefix / "lib" / "node_modules" / name / "package.json"
        if os.name == "nt":
            manifest = prefix / "node_modules" / name / "package.json"
        bins = json.loads(manifest.read_text(encoding="utf-8")).get("bin")
        if isinstance(bins, str):
            names = [name.rsplit("/", 1)[-1]]
        elif isinstance(bins, dict) and bins:
            names = list(bins)
        else:
            raise AgentInstallError(f"{name} has no command to run")
        bin_dir = prefix if os.name == "nt" else prefix / "bin"
        for bin_name in names:
            for candidate in (bin_dir / bin_name, bin_dir / f"{bin_name}.cmd"):
                if candidate.is_file():
                    return str(candidate)
        raise AgentInstallError(f"{name} installed no command")

    async def _install_uv(self, tool_dir: Path, spec: str, agent_id: str) -> str:
        bin_dir = tool_dir / "bin"
        await self._run(
            _runner("uv") or "uv",
            "tool",
            "install",
            "--force",
            spec,
            env={"UV_TOOL_DIR": str(tool_dir), "UV_TOOL_BIN_DIR": str(bin_dir)},
        )
        package = re.split(r"==|@", spec, maxsplit=1)[0].split("[", 1)[0]
        candidates = [agent_id, package, package.removesuffix("-acp")]
        for name in candidates:
            for candidate in (bin_dir / name, bin_dir / f"{name}.exe"):
                if candidate.is_file():
                    return str(candidate)
        found = (
            sorted(path for path in bin_dir.iterdir() if path.is_file()) if bin_dir.is_dir() else []
        )
        if len(found) == 1:
            return str(found[0])
        raise AgentInstallError(f"{package} installed no command named {agent_id}")


def _safe_member(name: str) -> bool:
    path = PurePosixPath(name.replace("\\", "/"))
    return not path.is_absolute() and ".." not in path.parts


def _unpack(archive: Path, destination: Path) -> None:
    name = archive.name.lower()
    if name.endswith((".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".tar")):
        with tarfile.open(archive) as bundle:
            if not all(_safe_member(member.name) for member in bundle.getmembers()):
                raise AgentInstallError("The download contains unsafe paths")
            bundle.extractall(destination, filter="data")
    elif name.endswith(".zip"):
        with zipfile.ZipFile(archive) as bundle:
            if not all(_safe_member(member) for member in bundle.namelist()):
                raise AgentInstallError("The download contains unsafe paths")
            bundle.extractall(destination)
    else:
        # A bare executable.
        shutil.copy2(archive, destination / archive.name)
