"""One scope's MCP server connections: opened once, held, health-checked, retried.

Each scope that owns MCP servers (a workspace, the global config, the runtime
defaults) keeps its connections here. An entry holds ONE reference to its
server (``__aenter__``), so agent runs re-entering the same object only bump
pydantic-ai's refcount instead of reconnecting — for a stdio server that is the
difference between a warm child process and a cold start per turn.

The servers are pydantic-ai ``MCPToolset``s, whose FastMCP client runs the
session in its own task, so they can be entered and exited from any task; no
per-connection task is needed to keep anyio cancel scopes straight.

Liveness is the health sweep's job (:meth:`McpConnections.check_health`): ping
every live server, mark one dead after repeated misses, and reconnect dead
servers — and servers whose FIRST connect failed — on an exponential backoff.
A server cannot report its own transport death reliably (a SIGKILLed stdio
child leaves its session looking connected), so the ping is the detector.

Reconnects re-enter the SAME server object, so agents already built on it pick
the revived session up without a rebuild. pydantic-ai's enter is refcounted:
while an in-flight run still holds the object, re-entering would hand back the
dead session, so such a reconnect is deferred to the next sweep.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

import structlog
from cairnly_sdk.core.errors import describe_exception

logger = structlog.get_logger(__name__)

# Retry backoff for a server that is not connected: a server lost after
# connecting is retried on the sweep that marks it dead, then 60s * 2^failures,
# capped; a server whose first connect failed starts one step in.
_RETRY_BACKOFF_BASE_SECONDS = 60.0
_RETRY_BACKOFF_CAP_SECONDS = 600.0

# A single reconnect attempt (transport enter + MCP initialize) is bounded so a
# black-holed server cannot stall a health sweep — or the approval-resume path
# that runs one — indefinitely.
_RECONNECT_ATTEMPT_TIMEOUT_SECONDS = 15.0

# Releasing a server must not hang a refresh or shutdown on a wedged transport.
_RELEASE_TIMEOUT_SECONDS = 5.0

# Consecutive ping misses before a connection is declared dead. One miss is
# routinely a busy server (a stdio server executing a long tool call answers
# nothing); tearing it down would kill the in-flight call.
_PING_MISS_THRESHOLD = 2

# Callback: (alias, state, error) where state is one of
# "lost" | "reconnecting" | "reconnected" | "reconnect_failed".
OnStateChange = Callable[[str, str, str | None], Awaitable[None]]

EntryState = Literal["connecting", "connected", "lost", "failed"]
_RETRIED_STATES = ("lost", "failed")


@dataclass(slots=True)
class _Entry:
    server: Any
    # "connecting": its first connect is in flight; health sweeps leave it to
    # that connect. "connected": live and held. "lost": was connected, then
    # died. "failed": its first connect failed. Only "connected" entries are
    # handed out; "lost" and "failed" ones are retried by check_health.
    state: EntryState
    held: bool = False  # whether this entry holds a reference to the server
    failures: int = 0
    next_retry_at: float = 0.0  # time.monotonic() deadline for the next retry
    ping_misses: int = 0
    last_error: str | None = None


async def ping_server(server: Any, timeout: float) -> bool:
    """True if *server*'s MCP session (its FastMCP ``client``) answers a ping
    within *timeout*."""
    try:
        return bool(await asyncio.wait_for(server.client.ping(), timeout))
    except Exception:  # timeouts, closed streams, transport groups
        return False
    except asyncio.CancelledError:
        # FastMCP re-raises a session task's cancellation into a pending
        # request; only a cancellation of this task itself is ours to pass on.
        task = asyncio.current_task()
        if task is not None and task.cancelling():
            raise
        return False


class McpConnections:
    """The live MCP servers of one scope, by alias."""

    def __init__(self, *, on_state_change: OnStateChange | None = None) -> None:
        self._entries: dict[str, _Entry] = {}
        self._on_state_change = on_state_change
        self._health_lock = asyncio.Lock()
        # Per-alias mutation locks: connect/disconnect/reconnect for the SAME
        # alias serialise, so a config refresh can never interleave with an
        # in-flight reconnect and resurrect a server the user just removed.
        self._alias_locks: dict[str, asyncio.Lock] = {}
        # Strong refs to in-flight state-change notifications (an unreferenced
        # task may be garbage-collected mid-flight); drained on close().
        self._notify_tasks: set[asyncio.Task[None]] = set()

    # ------------------------------------------------------------------
    # Connect / disconnect
    # ------------------------------------------------------------------

    async def connect(self, alias: str, server: Any) -> None:
        """Connect *server* under *alias* and hold it; no-op if already live.

        Raises if the connect fails — and keeps the server as a "failed" entry,
        so the health sweep retries it on backoff instead of the alias dropping
        out until the next config edit. A not-live entry for the alias is
        replaced by *server*. Bound the call with ``asyncio.wait_for``: a
        cancelled connect is recorded as a failure too.
        """
        async with self._alias_lock(alias):
            existing = self._entries.get(alias)
            if existing is not None:
                if existing.state == "connected":
                    return
                await self._release(alias, existing)
            entry = _Entry(server=server, state="connecting")
            self._entries[alias] = entry
            try:
                await self._hold(entry)
            except BaseException as exc:
                entry.state = "failed"
                entry.failures = 1
                entry.last_error = (
                    "connect cancelled (timed out or shutting down)"
                    if isinstance(exc, asyncio.CancelledError)
                    else describe_exception(exc)
                )
                entry.next_retry_at = time.monotonic() + _backoff(entry.failures)
                raise
            entry.state = "connected"
        logger.debug("MCP connection opened", alias=alias)

    async def disconnect(self, alias: str) -> None:
        """Drop *alias* and release its server. Serialised per alias: a
        disconnect issued while a reconnect is in flight waits for it, then
        releases whatever it (re)established — removed means removed."""
        async with self._alias_lock(alias):
            entry = self._entries.pop(alias, None)
            if entry is None:
                return
            await self._release(alias, entry)
        logger.debug("MCP connection closed", alias=alias)

    async def close(self) -> None:
        """Disconnect everything and drain pending state notifications."""
        for alias in list(self._entries):
            await self.disconnect(alias)
        if self._notify_tasks:
            await asyncio.gather(*list(self._notify_tasks), return_exceptions=True)

    # ------------------------------------------------------------------
    # Read
    # ------------------------------------------------------------------

    def get(self, alias: str) -> Any | None:
        """The live server for *alias*, or ``None``."""
        entry = self._entries.get(alias)
        return entry.server if entry is not None and entry.state == "connected" else None

    def connected_aliases(self) -> set[str]:
        return {a for a, e in self._entries.items() if e.state == "connected"}

    def known_aliases(self) -> set[str]:
        """Every alias the pool holds an entry for, whatever its state."""
        return set(self._entries)

    def dead_aliases(self) -> set[str]:
        """Known but not live: lost after connecting, or never connected.
        Both are retried by :meth:`check_health`."""
        return {a for a, e in self._entries.items() if e.state in _RETRIED_STATES}

    def failed_aliases(self) -> set[str]:
        """Servers that have not connected yet (their first connect failed)."""
        return {a for a, e in self._entries.items() if e.state == "failed"}

    def last_error(self, alias: str) -> str | None:
        entry = self._entries.get(alias)
        return entry.last_error if entry is not None else None

    # ------------------------------------------------------------------
    # Health
    # ------------------------------------------------------------------

    async def check_health(
        self,
        *,
        timeout: float = 3.0,
        reconnect: bool = True,
        force: bool = False,
    ) -> dict[str, bool]:
        """Ping live servers, mark persistently unresponsive ones dead, and
        reconnect not-live ones whose backoff has elapsed (all of them when
        ``force`` is true — the pre-resume path, which also treats a single
        ping miss as death because it is about to run on that transport).

        Returns ``{alias: healthy}`` for every known alias but one still making
        its first connect. Serialised so the periodic sweep and an on-demand
        pre-resume heal can't interleave.
        """
        async with self._health_lock:
            results: dict[str, bool] = {}

            live = [(a, e) for a, e in self._entries.items() if e.state == "connected"]
            pings = await asyncio.gather(
                *(ping_server(entry.server, timeout) for _, entry in live)
            )
            for (alias, entry), healthy in zip(live, pings, strict=True):
                results[alias] = healthy
                if healthy:
                    entry.ping_misses = 0
                    continue
                # A concurrent disconnect/refresh may have replaced this entry
                # mid-ping.
                if self._entries.get(alias) is not entry:
                    continue
                entry.ping_misses += 1
                if entry.ping_misses < _PING_MISS_THRESHOLD and not force:
                    logger.info(
                        "MCP health ping missed", alias=alias, misses=entry.ping_misses
                    )
                    continue
                entry.state = "lost"
                entry.last_error = "health ping failed"
                entry.next_retry_at = 0.0  # retry on this sweep
                logger.warning("MCP health ping failed", alias=alias)
                self._fire(alias, "lost", entry.last_error)

            if not reconnect:
                return results

            now = time.monotonic()
            retry = [(a, e) for a, e in self._entries.items() if e.state in _RETRIED_STATES]
            for alias, _ in retry:
                results[alias] = False  # not-due entries stay unhealthy
            due = [(a, e) for a, e in retry if force or now >= e.next_retry_at]
            if due:
                outcomes = await asyncio.gather(
                    *(self._reconnect(alias, entry) for alias, entry in due)
                )
                for (alias, _), ok in zip(due, outcomes, strict=True):
                    results[alias] = ok
            return results

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _alias_lock(self, alias: str) -> asyncio.Lock:
        lock = self._alias_locks.get(alias)
        if lock is None:
            lock = self._alias_locks[alias] = asyncio.Lock()
        return lock

    async def _reconnect(self, alias: str, entry: _Entry) -> bool:
        """Re-enter a not-live server (the same object), bounded per attempt;
        failure arms the backoff.

        A server that never connected already reported its failure on the
        first attempt, so its retries stay quiet until one succeeds — repeating
        the failure every sweep would re-fire it to every listener.
        """
        async with self._alias_lock(alias):
            if self._entries.get(alias) is not entry:
                return False  # replaced/removed by a concurrent connect/disconnect
            if entry.state not in _RETRIED_STATES:
                # Revived while this sweep waited for the alias lock.
                return entry.state == "connected"
            loud = entry.state == "lost"
            if loud:
                self._fire(alias, "reconnecting", None)
            try:
                # Release our own reference first so the enter really rebuilds
                # the transport instead of bumping the refcount on a dead one.
                await self._release(alias, entry)
                if getattr(entry.server, "is_running", False):
                    # An in-flight run still holds it: re-entering now would
                    # no-op onto the dead session and falsely report recovery.
                    raise RuntimeError(
                        "MCP server context still entered by another holder; "
                        "deferring reconnect"
                    )
                await asyncio.wait_for(
                    self._hold(entry), _RECONNECT_ATTEMPT_TIMEOUT_SECONDS
                )
            except Exception as exc:
                entry.failures += 1
                entry.last_error = describe_exception(exc)
                entry.next_retry_at = time.monotonic() + _backoff(entry.failures)
                logger.warning(
                    "MCP reconnect failed",
                    alias=alias,
                    failures=entry.failures,
                    error=entry.last_error,
                )
                if loud:
                    self._fire(alias, "reconnect_failed", entry.last_error)
                return False
            entry.state = "connected"
            entry.failures = 0
            entry.ping_misses = 0
            entry.last_error = None
        logger.info("MCP connection restored", alias=alias)
        if not loud:
            self._fire(alias, "reconnecting", None)
        self._fire(alias, "reconnected", None)
        return True

    @staticmethod
    async def _hold(entry: _Entry) -> None:
        await entry.server.__aenter__()
        entry.held = True

    async def _release(self, alias: str, entry: _Entry) -> None:
        """Give back this entry's reference (the transport closes once no run
        holds it either). Never raises."""
        if not entry.held:
            return
        entry.held = False
        try:
            await asyncio.wait_for(
                entry.server.__aexit__(None, None, None), _RELEASE_TIMEOUT_SECONDS
            )
        except Exception:
            logger.warning("MCP connection release failed", alias=alias, exc_info=True)

    def _fire(self, alias: str, state: str, error: str | None) -> None:
        """Fan a state change out to the callback (fire-and-forget — a slow or
        failing observer must not stall pool operations)."""
        if self._on_state_change is None:
            return
        callback = self._on_state_change

        async def _notify() -> None:
            try:
                await callback(alias, state, error)
            except Exception:
                logger.warning(
                    "MCP state-change callback failed",
                    alias=alias,
                    state=state,
                    exc_info=True,
                )

        task = asyncio.get_running_loop().create_task(_notify())
        self._notify_tasks.add(task)
        task.add_done_callback(self._notify_tasks.discard)


def _backoff(failures: int) -> float:
    return min(
        _RETRY_BACKOFF_BASE_SECONDS * (2 ** min(failures - 1, 4)),
        _RETRY_BACKOFF_CAP_SECONDS,
    )
