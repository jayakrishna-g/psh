"""Qoder's Agent SDK, fetched on the user's machine and loaded from Cairnly's data folder.

The SDK is proprietary (the Qoder Product Service Terms), so Cairnly neither ships
it in the runtime nor lists it as a dependency. When the user turns Qoder on,
Cairnly fetches the pinned source distribution (a few hundred KB; the wheels add
their own ``qodercli``, which Cairnly does not use), checks its hash, and unpacks
the pure-Python package into ``<data>/acp/agents/qoder-sdk/<version>/``. It
is imported from there with the runtime's own dependencies: the SDK declares
``mcp<2``, but only its ``create_sdk_mcp_server`` needs the old API, and Cairnly
serves its tools with its own server object instead
(:class:`~local_runtime.acp.native.qoder.chat.CairnlyToolsServer`).
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import io
import os
import re
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath
from types import ModuleType
from urllib.parse import urljoin

import httpx2
import structlog
from cairnly_sdk.core.errors import describe_exception

from local_runtime.network.http import make_http_client

logger = structlog.get_logger(__name__)

PACKAGE = "qoder-agent-sdk"
VERSION = "1.0.17"
SDIST = f"qoder_agent_sdk-{VERSION}.tar.gz"
SDIST_SHA256 = "4eb73920f8d5efd8d2abd1f4997350f2ef974682a56eb8587d123134c9656740"
# Where the package sits inside the source distribution.
_SOURCE_ROOT = PurePosixPath(f"qoder_agent_sdk-{VERSION}/src/qoder_agent_sdk")
# Simple-API indexes tried in order: the user's own first, then PyPI.
DEFAULT_INDEXES = ("https://pypi.org/simple/",)
DOWNLOAD_TIMEOUT_SECONDS = 60.0

_lock = asyncio.Lock()


class QoderSdkUnavailable(RuntimeError):
    """The SDK could not be fetched or loaded."""


def sdk_dir(data_dir: Path) -> Path:
    return data_dir / "acp" / "agents" / "qoder-sdk" / VERSION


def installed(data_dir: Path) -> bool:
    return (sdk_dir(data_dir) / "qoder_agent_sdk" / "__init__.py").is_file()


def indexes() -> list[str]:
    own = [
        os.environ[name] for name in ("UV_DEFAULT_INDEX", "PIP_INDEX_URL") if os.environ.get(name)
    ]
    return list(dict.fromkeys([*own, *DEFAULT_INDEXES]))


def unpack(archive: bytes, target: Path) -> None:
    """Unpack the SDK's package from its source distribution into ``target``, atomically."""
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".qoder-sdk-", dir=target.parent))
    try:
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            for member in tar.getmembers():
                path = PurePosixPath(member.name)
                if not path.is_relative_to(_SOURCE_ROOT) or not (member.isfile() or member.isdir()):
                    continue
                relative = PurePosixPath("qoder_agent_sdk") / path.relative_to(_SOURCE_ROOT)
                member.name = str(relative)
                tar.extract(member, staging, filter="data")
        if not (staging / "qoder_agent_sdk" / "__init__.py").is_file():
            raise QoderSdkUnavailable(f"{SDIST} has no qoder_agent_sdk package")
        shutil.rmtree(target, ignore_errors=True)
        staging.rename(target)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


async def _download(client: httpx2.AsyncClient, index: str) -> bytes:
    page = await client.get(urljoin(index.rstrip("/") + "/", f"{PACKAGE}/"))
    page.raise_for_status()
    link = next(
        (
            href
            for href in re.findall(r'href="([^"]+)"', page.text)
            if href.split("#", 1)[0].endswith("/" + SDIST)
        ),
        None,
    )
    if link is None:
        raise QoderSdkUnavailable(f"{index} does not list {SDIST}")
    archive = await client.get(urljoin(str(page.url), link.split("#", 1)[0]))
    archive.raise_for_status()
    if hashlib.sha256(archive.content).hexdigest() != SDIST_SHA256:
        raise QoderSdkUnavailable(f"{SDIST} from {index} does not match its pinned hash")
    return archive.content


async def install(data_dir: Path) -> Path:
    """Fetch and unpack the pinned SDK unless it is there already (on the runtime's transport)."""
    async with _lock:
        target = sdk_dir(data_dir)
        if installed(data_dir):
            return target
        errors: list[str] = []
        async with make_http_client(
            timeout=DOWNLOAD_TIMEOUT_SECONDS, follow_redirects=True
        ) as client:
            for index in indexes():
                try:
                    archive = await _download(client, index)
                except Exception as error:
                    errors.append(describe_exception(error))
                    continue
                await asyncio.to_thread(unpack, archive, target)
                logger.info("qoder_sdk_installed", version=VERSION, index=index)
                return target
        raise QoderSdkUnavailable(f"Could not fetch Qoder's SDK {VERSION}: {'; '.join(errors)}")


def load(data_dir: Path) -> ModuleType:
    """The installed SDK, imported from Cairnly's data folder."""
    if not installed(data_dir):
        raise QoderSdkUnavailable("Qoder's SDK is not installed yet")
    folder = str(sdk_dir(data_dir))
    if folder not in sys.path:
        sys.path.insert(0, folder)
    return importlib.import_module("qoder_agent_sdk")


async def ensure(data_dir: Path | None) -> ModuleType:
    if data_dir is None:
        raise QoderSdkUnavailable("Qoder needs the runtime's data folder for its SDK")
    if "qoder_agent_sdk" in sys.modules:
        return sys.modules["qoder_agent_sdk"]
    await install(data_dir)
    return await asyncio.to_thread(load, data_dir)
