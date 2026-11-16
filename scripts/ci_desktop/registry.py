"""In-process desktop CI build registry client."""

from __future__ import annotations

import errno
import ssl
from asyncio import sleep
from collections.abc import MutableMapping
from typing import Any

import httpx
import httpx2
import structlog
from botocore.exceptions import (
    ConnectionClosedError,
    ConnectTimeoutError,
    EndpointConnectionError,
    ReadTimeoutError,
)
from botocore.exceptions import (
    SSLError as BotoSSLError,
)
from pymongo.errors import ConnectionFailure

from .env import (
    first_string,
    registry_settings,
)

# Marketplace is a hosted service outside this repository. These imports need
# its package installed in the environment running the CI scripts.
# isort: split

from marketplace.desktop_updates.ci_builds import (
    DesktopCiBuildSetup,
    DesktopCiBuildUpdate,
    ci_build_response,
    get_ci_build,
    setup_ci_build,
    update_ci_build,
)
from marketplace.desktop_updates.service import activate_ci_build, load_active_desktop_update_build
from storage.mongo import close_mongo, init_mongo

logger = structlog.get_logger(__name__)
_ACTIVATION_ATTEMPTS = 3


def _activation_retryable(error: Exception) -> bool:
    """Retry transport failures, preserving permanent config/auth failures."""
    chain: list[BaseException] = []
    current: BaseException | None = error
    while current is not None and all(current is not item for item in chain):
        chain.append(current)
        reason = getattr(current, "reason", None)
        current = (
            current.__cause__
            or current.__context__
            or (reason if isinstance(reason, BaseException) else None)
        )
    if any(isinstance(item, ssl.SSLCertVerificationError | BotoSSLError) for item in chain):
        return False
    for item in chain:
        status = getattr(item, "status_code", None)
        if isinstance(status, int) and 400 <= status < 500 and status not in (408, 429):
            return False
    network_errors = (
        ConnectionError,
        TimeoutError,
        ConnectionFailure,
        httpx.NetworkError,
        httpx.TimeoutException,
        httpx.RemoteProtocolError,
        httpx2.NetworkError,
        httpx2.TimeoutException,
        httpx2.RemoteProtocolError,
        ConnectionClosedError,
        ConnectTimeoutError,
        EndpointConnectionError,
        ReadTimeoutError,
    )
    return any(
        isinstance(item, network_errors)
        or (
            isinstance(item, OSError)
            and item.errno
            in (
                errno.ECONNRESET,
                errno.ECONNABORTED,
                errno.ETIMEDOUT,
                errno.EPIPE,
                errno.ECONNREFUSED,
                errno.ENETUNREACH,
                errno.EHOSTUNREACH,
            )
        )
        for item in chain
    )


class DesktopCiRegistryError(RuntimeError):
    """Raised when the desktop CI registry rejects an operation."""


def registry_error(exc: Exception, operation: str) -> DesktopCiRegistryError:
    status_code = getattr(exc, "status_code", None)
    detail = getattr(exc, "detail", None)
    if status_code:
        return DesktopCiRegistryError(f"{operation} failed: HTTP {status_code}: {detail or exc}")
    return DesktopCiRegistryError(f"{operation} failed: {exc}")


async def setup_desktop_ci_build(
    body: dict[str, Any],
    *,
    env: MutableMapping[str, str] | None = None,
) -> dict[str, Any]:
    settings = registry_settings(env)

    try:
        payload = DesktopCiBuildSetup.model_validate(body)
        await init_mongo()
        try:
            build = await setup_ci_build(payload, settings.actor_email)
            return ci_build_response(build)
        finally:
            await close_mongo()
    except DesktopCiRegistryError:
        raise
    except Exception as exc:
        raise registry_error(exc, "Desktop CI build setup") from exc


async def get_desktop_ci_build(
    body: dict[str, Any],
    *,
    env: MutableMapping[str, str] | None = None,
) -> dict[str, Any]:
    try:
        payload = DesktopCiBuildSetup.model_validate(body)
        await init_mongo()
        try:
            build = await get_ci_build(payload)
            return ci_build_response(build)
        finally:
            await close_mongo()
    except DesktopCiRegistryError:
        raise
    except Exception as exc:
        raise registry_error(exc, "Desktop CI build lookup") from exc


async def update_desktop_ci_build(
    *,
    channel: str,
    build_id: str,
    body: dict[str, Any],
    env: MutableMapping[str, str] | None = None,
) -> dict[str, Any]:
    settings = registry_settings(env)
    channel = first_string(channel)
    build_id = first_string(build_id)
    if not channel or not build_id:
        raise DesktopCiRegistryError("Desktop CI build update requires channel and build_id")

    try:
        payload = DesktopCiBuildUpdate.model_validate(body)
        await init_mongo()
        try:
            build = await update_ci_build(channel, build_id, payload, settings.actor_email)
            return ci_build_response(build)
        finally:
            await close_mongo()
    except DesktopCiRegistryError:
        raise
    except Exception as exc:
        raise registry_error(exc, "Desktop CI build update") from exc


async def activate_desktop_ci_build(
    *,
    channel: str,
    build_id: str,
    source_id: str = "",
    env: MutableMapping[str, str] | None = None,
) -> dict[str, Any]:
    """Point a desktop update channel at a finished CI build (nightly's auto-activation)."""
    settings = registry_settings(env)
    channel = first_string(channel)
    build_id = first_string(build_id)
    if not channel or not build_id:
        raise DesktopCiRegistryError("Desktop CI build activation requires channel and build_id")

    # Marketplace's top-level `config` module: imported here because isort
    # would hoist a module-level import above `.env`, which sets up sys.path.
    from config import get_settings

    try:
        await init_mongo()
        try:
            requested_source = first_string(source_id) or None
            unset = object()
            baseline: object = unset

            async def confirmed_active() -> Any:
                nonlocal baseline
                current = await load_active_desktop_update_build(channel)  # type: ignore[arg-type]
                if (
                    current is not None
                    and current.build_id == build_id
                    and (requested_source is None or current.source_id == requested_source)
                ):
                    return current
                identity = (
                    None
                    if current is None
                    else (
                        current.source_id,
                        current.build_id,
                        current.activated_at,
                    )
                )
                if baseline is unset:
                    baseline = identity
                elif identity != baseline:
                    raise DesktopCiRegistryError(
                        f"The active {channel} build changed during activation; refusing to overwrite it"
                    )
                return None

            for attempt in range(1, _ACTIVATION_ATTEMPTS + 1):
                try:
                    active = await confirmed_active()
                    if active is None:
                        active = await activate_ci_build(
                            channel,  # type: ignore[arg-type]
                            build_id,
                            settings.actor_email,
                            get_settings(),
                            source_id=requested_source,
                        )
                    return active.model_dump(mode="json")
                except Exception as exc:
                    if not _activation_retryable(exc):
                        raise
                    # A reset can follow a successful DB write. Read it back
                    # before replaying, including after the final attempt.
                    try:
                        active = await confirmed_active()
                    except Exception as read_error:
                        if not _activation_retryable(read_error):
                            raise read_error from exc
                    else:
                        if active is not None:
                            return active.model_dump(mode="json")
                    if attempt == _ACTIVATION_ATTEMPTS:
                        raise
                    logger.warning(
                        "desktop_ci_activation_retry",
                        channel=channel,
                        build_id=build_id,
                        attempt=attempt,
                        max_attempts=_ACTIVATION_ATTEMPTS,
                        error_class=type(exc).__name__,
                    )
                    await sleep(attempt)
        finally:
            await close_mongo()
    except DesktopCiRegistryError:
        raise
    except Exception as exc:
        raise registry_error(exc, "Desktop CI build activation") from exc
