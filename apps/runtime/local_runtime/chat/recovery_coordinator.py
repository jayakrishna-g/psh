"""Runtime-owned scheduling of durable model requests; no client is required."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Awaitable, Callable

import httpx2

from local_runtime.network.http import make_http_client
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore

logger = logging.getLogger(__name__)


async def endpoint_reachable(endpoint: str) -> bool:
    """Test the same HTTP route without credentials, a prompt, or model work.

    Any HTTP response (including 401/405) proves reachability, not permission
    or model readiness. The actual request reports auth/configuration failures.
    Redirects are not followed; credentials are never forwarded by this probe.
    """
    try:
        async with make_http_client(timeout=5.0, follow_redirects=False) as client:
            async with client.stream("HEAD", endpoint):
                return True
    except httpx2.TransportError:
        return False


class RecoveryDeferred(RuntimeError):
    """Admission is temporarily unavailable; retain the checkpoint."""


class RecoveryCoordinator:
    def __init__(
        self,
        store: RecoveryStore,
        *,
        resume: Callable[[RecoveryCheckpoint], Awaitable[None]],
        validate: Callable[[RecoveryCheckpoint], Awaitable[bool]],
        probe: Callable[[str], Awaitable[bool]] = endpoint_reachable,
        interval: float = 15.0,
        max_concurrent: int = 4,
        can_run: Callable[[], bool] = lambda: True,
        waiting: Callable[[RecoveryCheckpoint], Awaitable[None]] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.store = store
        self.resume = resume
        self.validate = validate
        self.probe = probe
        self.interval = interval
        self.max_concurrent = max_concurrent
        self.can_run = can_run
        self.waiting = waiting
        self.clock = clock
        self._waiters: set[asyncio.Event] = set()
        self.owner = uuid.uuid4().hex
        self._wake = asyncio.Event()
        self._tick_lock = asyncio.Lock()
        self._workers: dict[str, asyncio.Task] = {}
        self._loop: asyncio.Task | None = None
        self._closed = False

    async def start(self) -> None:
        if self._loop is not None:
            return
        # Caller owns the exclusive Runtime storage lease before this point.
        await self.store.reconcile_startup()
        self._loop = asyncio.create_task(self._run(), name="model-request-recovery")

    def wake(self) -> None:
        self._wake.set()
        for waiter in self._waiters:
            waiter.set()

    async def wait_for_network_change(self, timeout: float) -> None:
        waiter = asyncio.Event()
        self._waiters.add(waiter)
        try:
            await asyncio.wait_for(waiter.wait(), timeout=timeout)
        except TimeoutError:
            pass
        finally:
            self._waiters.discard(waiter)

    async def _run(self) -> None:
        while not self._closed:
            self._wake.clear()
            try:
                await self.tick()
            except Exception:
                logger.exception("Model recovery scan failed")
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=self.interval)
            except TimeoutError:
                pass

    async def tick(self) -> None:
        async with self._tick_lock:
            if self._closed or not self.can_run():
                return
            # Share route checks within this scan, but never retain an offline
            # result across a reconnect wake or the next periodic scan.
            reachable: dict[str, bool] = {}
            for record in await self.store.pending():
                if len(self._workers) >= self.max_concurrent:
                    break
                if record.claimed_by is not None or record.chat_id in self._workers:
                    continue
                try:
                    if not await self.validate(record):
                        await self.store.update(
                            record.chat_id, record.request_id, state="superseded"
                        )
                        continue
                    if record.state == "retry_wait" and record.next_attempt_at > self.clock():
                        # Parked by a rate limit: it goes no sooner than the limit lifts.
                        if self.waiting is not None:
                            await self.waiting(record)
                        continue
                    if record.endpoint:
                        if record.endpoint not in reachable:
                            reachable[record.endpoint] = await self.probe(record.endpoint)
                        if not reachable[record.endpoint]:
                            if self.waiting is not None:
                                await self.waiting(record)
                            continue
                    claimed = await self.store.claim(record.chat_id, record.request_id, self.owner)
                    if claimed is None:
                        continue
                    task = asyncio.create_task(self._resume(claimed), name="recover-model-request")
                    self._workers[record.chat_id] = task
                    # Avoid a burst against a recovering gateway. This does not
                    # limit normal turns or the number of chats in a workspace.
                    await asyncio.sleep(0.05)
                except Exception:
                    logger.exception("Model recovery dispatch failed for chat %s", record.chat_id)

    async def _resume(self, record: RecoveryCheckpoint) -> None:
        try:
            await self.resume(record)
        except RecoveryDeferred:
            await self.store.update(record.chat_id, record.request_id, claimed_by=None)
        except asyncio.CancelledError:
            # Shutdown is not a user stop; startup will reclaim the checkpoint.
            raise
        except Exception:
            logger.exception("Model recovery failed for chat %s", record.chat_id)
            await self.store.update(record.chat_id, record.request_id, state="failed")
        finally:
            self._workers.pop(record.chat_id, None)

    async def close(self) -> None:
        self._closed = True
        tasks = [*self._workers.values()]
        if self._loop is not None:
            tasks.append(self._loop)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._workers.clear()
