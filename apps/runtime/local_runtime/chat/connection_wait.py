"""Connection waiting shared by parent and delegated model requests."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

import httpx2
from openai import APIConnectionError
from pydantic_ai.exceptions import ModelHTTPError
from cairnly_sdk.core.errors import find_exception, primary_leaf

from local_runtime.chat.recovery_coordinator import endpoint_reachable
from local_runtime.network import errors as http_errors

_PROBE_INTERVAL_SECONDS = 15.0


class RecoveryAborted(RuntimeError):
    """This request was cancelled, superseded, or exhausted its durable budget."""


class ModelConnectionWait:
    def __init__(
        self,
        *,
        probe: Callable[[str], Awaitable[bool]] = endpoint_reachable,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        emit: Callable[[dict], Awaitable[None]] | None = None,
        max_wait: float | None = None,
    ) -> None:
        self.probe = probe
        self.sleep = sleep
        self.emit = emit
        # None waits until the endpoint answers or the caller cancels.
        self.max_wait = max_wait
        self.needs_probe = False

    def transport_failed(self, error: BaseException) -> None:
        if find_exception(error, ModelHTTPError) is not None:
            return
        seen = set()
        connection_error = False
        cause: BaseException | None = error
        while cause is not None and id(cause) not in seen:
            seen.add(id(cause))
            leaf = primary_leaf(cause)
            # A response is evidence of connectivity, including SDK-wrapped
            # status errors. A read timeout alone is not proof of being offline.
            if isinstance(leaf, http_errors.HTTPStatusError):
                return
            # As in retryable_request_error: openai 3 leaves a raw OS
            # connection error unwrapped.
            if isinstance(
                leaf,
                (*http_errors.TransportError, TimeoutError, ConnectionError, APIConnectionError),
            ):
                connection_error = True
            cause = leaf.__cause__
        self.needs_probe = self.needs_probe or connection_error

    async def wait(
        self,
        endpoint: str,
        *,
        on_wait: Callable[[], Awaitable[None]],
        validate: Callable[[], Awaitable[None]] | None = None,
    ) -> bool:
        waiting = False
        deadline = None
        max_wait = self.max_wait
        if max_wait is not None:
            deadline = asyncio.get_running_loop().time() + max_wait
        try:
            # Probes and callbacks count against the limit, not only sleeps.
            async with asyncio.timeout_at(deadline) as limit:
                while self.needs_probe:
                    if validate is not None:
                        await validate()
                    if await self.probe(endpoint):
                        self.needs_probe = False
                        break
                    if not waiting:
                        await on_wait()
                        waiting = True
                    # No model attempt is reserved while offline; cancellation
                    # remains an ordinary cancellable await, including probes.
                    await self.sleep(_PROBE_INTERVAL_SECONDS)
        except TimeoutError:
            # Only a deadline (max_wait) can expire the limit.
            if not limit.expired() or max_wait is None:
                raise
            # A misconfigured host never answers. Fail the request rather than
            # hold the caller open indefinitely.
            raise RecoveryAborted(
                f"Model endpoint was unreachable for {max_wait / 60:g} minutes"
            ) from None
        return waiting

    async def before_send(self, request: httpx2.Request, attempt: int) -> bool:
        """Wait out a connection outage; returns whether this send waited."""
        endpoint = str(request.url.copy_with(username="", password="", query=None, fragment=None))

        async def waiting() -> None:
            if self.emit is not None:
                await self.emit(
                    {"status": "waiting_for_connection", "message": "Waiting for network…"}
                )

        waited = await self.wait(endpoint, on_wait=waiting)
        if waited and self.emit is not None:
            await self.emit({"status": "running", "message": "Connection restored. Resuming…"})
        return waited
