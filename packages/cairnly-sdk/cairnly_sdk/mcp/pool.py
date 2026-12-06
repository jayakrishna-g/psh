"""Connection pool for long-lived MCP server sessions.

Each connection is entered in its own dedicated asyncio task so that
anyio cancel scopes are isolated per-server.  Connections can be added
and removed in any order without corrupting each other's scope stacks.

The pool is the ONLY place in the system that manages MCP cancel scopes.

Liveness: pydantic-ai's ``MCPServer.__aenter__``/``__aexit__`` are REFCOUNTED
(``_running_count``) — re-entering a server whose previous context is still
held is a no-op that returns the same (possibly dead) ``ClientSession``.
Every replace/reconnect path here therefore stops the old lifecycle task
first (:meth:`_stop_entry`), driving ``__aexit__`` and the count back to
zero so the next ``__aenter__`` truly rebuilds the transport.
"""

from __future__ import annotations

import asyncio
import functools
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import structlog

from cairnly_sdk.core.errors import describe_exception, primary_leaf
from cairnly_sdk.mcp.clients import unwrap

logger = structlog.get_logger(__name__)

__all__ = ["MCPConnectionPool", "OnPoolStateChange", "describe_exception"]

# Reconnect backoff for a dead connection: first retry on the next health
# check, then 60s * 2^failures, capped.
_RECONNECT_BACKOFF_BASE_SECONDS = 60.0
_RECONNECT_BACKOFF_CAP_SECONDS = 600.0

# A single reconnect attempt (transport __aenter__ + MCP initialize) is
# bounded so a black-holed server cannot stall a health sweep — or the
# approval-resume path that runs one — indefinitely.
_RECONNECT_ATTEMPT_TIMEOUT_SECONDS = 15.0

# Grace period for a lifecycle task to exit after its stop_event is set
# before escalating to cancellation (a hung __aenter__/__aexit__ never
# observes the event).
_TEARDOWN_TIMEOUT_SECONDS = 5.0

# Consecutive ping misses before a connection is declared dead. One miss is
# routinely a busy server (a stdio server executing a long tool call answers
# nothing); tearing it down would kill the in-flight call.
_PING_MISS_THRESHOLD = 2


# Callback: (alias, state, error) where state is one of
# "lost" | "reconnecting" | "reconnected" | "reconnect_failed".
OnPoolStateChange = Callable[[str, str, str | None], Awaitable[None]]


@dataclass
class _PoolEntry:
    server: Any
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task[None] | None = None
    # "connected" | "dead". Dead entries stay in the pool (the server object is
    # needed for reconnection) but are excluded from get()/connected_aliases().
    state: str = "connected"
    failures: int = 0
    next_retry_at: float = 0.0  # time.monotonic() deadline for the next retry
    ping_misses: int = 0
    last_error: str | None = None


class MCPConnectionPool:
    """Manages long-lived MCP server connections with per-connection lifecycle tasks."""

    def __init__(
        self, *, on_state_change: OnPoolStateChange | None = None
    ) -> None:
        self._entries: dict[str, _PoolEntry] = {}
        self._logger = logger.bind(component="mcp_pool")
        self._on_state_change = on_state_change
        self._health_lock = asyncio.Lock()
        # Per-alias mutation locks: connect/disconnect/reconnect for the SAME
        # alias serialise, so a config refresh can never interleave with an
        # in-flight reconnect (pop -> handshake -> insert) and resurrect a
        # server the user just removed.
        self._alias_locks: dict[str, asyncio.Lock] = {}
        # Strong refs to in-flight state-change notify tasks (an unreferenced
        # task may be garbage-collected mid-flight); drained on close().
        self._notify_tasks: set[asyncio.Task[None]] = set()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def connect(self, alias: str, server: Any) -> None:
        """Enter an MCP server in a dedicated lifecycle task.

        Raises if the server's ``__aenter__`` fails.  No-ops if *alias*
        is already connected.  Serialised per alias with disconnect() and
        the health-sweep reconnect.
        """
        async with self._alias_lock(alias):
            await self._connect_locked(alias, server)

    async def connect_safe(self, alias: str, server: Any) -> None:
        """Like :meth:`connect` but logs and swallows failures."""
        try:
            await self.connect(alias, server)
        except BaseException as exc:
            # Unwrap ExceptionGroup so the actual cause shows up in logs.
            messages: list[str] = []
            queue: list[BaseException] = [exc]
            while queue:
                e = queue.pop(0)
                sub = getattr(e, "exceptions", None)
                if sub:
                    queue.extend(list(sub))
                else:
                    messages.append(f"{type(e).__name__}: {e}")
            self._logger.warning(
                "MCP server failed to connect; will retry lazily",
                alias=alias,
                error=" | ".join(messages) or str(exc),
                error_type=type(exc).__name__,
            )

    async def disconnect(self, alias: str) -> None:
        """Signal a connection's lifecycle task to exit and wait for teardown.

        Serialised per alias: a disconnect issued while a reconnect is in
        flight waits for it, then tears down whatever it (re)established —
        removed means removed.
        """
        async with self._alias_lock(alias):
            entry = self._entries.pop(alias, None)
            if entry is None:
                return
            await self._stop_entry(alias, entry)
        self._logger.debug("MCP connection closed", alias=alias)

    def get(self, alias: str) -> Any | None:
        """Return an entered, live MCP server, or ``None``."""
        entry = self._entries.get(alias)
        return entry.server if entry and entry.state == "connected" else None

    def get_many(self, aliases: list[str]) -> list[Any]:
        """Return entered, live servers for the given aliases (skip missing/dead)."""
        servers: list[Any] = []
        for alias in aliases:
            entry = self._entries.get(alias)
            if entry and entry.state == "connected":
                servers.append(entry.server)
        return servers

    def connected_aliases(self) -> set[str]:
        """Return the set of currently LIVE alias names (dead ones excluded,
        so config refreshes naturally reconnect them via their 'added' set)."""
        return {a for a, e in self._entries.items() if e.state == "connected"}

    def dead_aliases(self) -> set[str]:
        """Aliases whose connection died and has not been re-established."""
        return {a for a, e in self._entries.items() if e.state == "dead"}

    async def close(self) -> None:
        """Disconnect every connection and drain pending state notifications."""
        for alias in list(self._entries):
            await self.disconnect(alias)
        if self._notify_tasks:
            await asyncio.gather(*list(self._notify_tasks), return_exceptions=True)

    async def check_health(
        self,
        *,
        timeout: float = 3.0,
        reconnect: bool = True,
        force: bool = False,
    ) -> dict[str, bool]:
        """Ping live connections; mark persistently unresponsive ones dead;
        reconnect dead ones whose backoff has elapsed (all of them when
        ``force`` is true — the pre-resume path, which also treats a single
        ping miss as death because it is about to run on that transport).

        Returns ``{alias: healthy}`` for every known alias. Serialised by an
        internal lock so the periodic sweep and an on-demand pre-resume heal
        can't interleave reconnect attempts.
        """
        async with self._health_lock:
            results: dict[str, bool] = {}

            live = [
                (alias, entry)
                for alias, entry in self._entries.items()
                if entry.state == "connected"
            ]
            pings = await asyncio.gather(
                *(self._ping(entry.server, timeout) for _, entry in live)
            )
            for (alias, entry), healthy in zip(live, pings, strict=False):
                results[alias] = healthy
                if healthy:
                    entry.ping_misses = 0
                    continue
                # Re-check identity: a concurrent disconnect/refresh may have
                # replaced or deliberately stopped this entry mid-ping.
                if self._entries.get(alias) is not entry or entry.stop_event.is_set():
                    continue
                entry.ping_misses += 1
                if entry.ping_misses < _PING_MISS_THRESHOLD and not force:
                    self._logger.info(
                        "MCP health ping missed",
                        alias=alias,
                        misses=entry.ping_misses,
                    )
                    continue
                entry.state = "dead"
                entry.last_error = "health ping failed"
                self._logger.warning("MCP health ping failed", alias=alias)
                self._fire_state_change(alias, "lost", entry.last_error)

            if not reconnect:
                return results

            now = time.monotonic()
            dead = [
                (alias, entry)
                for alias, entry in list(self._entries.items())
                if entry.state == "dead"
            ]
            due = [
                (alias, entry)
                for alias, entry in dead
                if force or now >= entry.next_retry_at
            ]
            for alias, _ in dead:
                results[alias] = False  # not-due entries stay unhealthy
            if due:
                outcomes = await asyncio.gather(
                    *(self._reconnect(alias, entry) for alias, entry in due)
                )
                for (alias, _), ok in zip(due, outcomes, strict=False):
                    results[alias] = ok

            return results

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    def _alias_lock(self, alias: str) -> asyncio.Lock:
        lock = self._alias_locks.get(alias)
        if lock is None:
            lock = self._alias_locks[alias] = asyncio.Lock()
        return lock

    async def _connect_locked(self, alias: str, server: Any) -> None:
        """Connect with the alias lock held.

        A dead entry is left IN PLACE until the replacement is live — the
        successful insert below overwrites it atomically. Every early exit
        (failed handshake, attempt timeout, cancellation mid-teardown) must
        leave the dead record and its backoff state in the pool, or the alias
        silently drops out of recovery until a config edit or restart.
        """
        existing = self._entries.get(alias)
        if existing is not None:
            if existing.state == "connected":
                return
            # Drive the old context's __aexit__ before re-entering: with the
            # old lifecycle still parked (ping-death), pydantic-ai's refcounted
            # __aenter__ would no-op and hand back the same dead session.
            await self._stop_entry(alias, existing)
            if getattr(unwrap(server), "is_running", False):
                # Another holder still pins the refcount (an in-flight agent
                # run entered this server as a toolset): re-entering now would
                # no-op onto the dead session and falsely report recovery.
                # Fail the attempt; backoff retries after the run ends.
                raise RuntimeError(
                    "MCP server context still entered by another holder; "
                    "deferring reconnect"
                )

        entry = _PoolEntry(server=server)
        ready: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        entry.task = asyncio.create_task(
            self._lifecycle(entry, ready),
            name=f"mcp-{alias}",
        )

        try:
            await ready
        except BaseException:
            await self._stop_entry(alias, entry)
            raise

        self._entries[alias] = entry
        # Death watch: MCP transports run anyio task groups on this lifecycle
        # task; when a transport dies (SSE idle timeout, stdio child exit,
        # laptop sleep), the task unwinds on its own. Without the watch, the
        # pool would keep listing the alias as connected and hand out a closed
        # server — the next run would die inside anyio with an opaque
        # "unhandled errors in a TaskGroup".
        entry.task.add_done_callback(
            functools.partial(self._on_lifecycle_done, alias, entry)
        )
        self._logger.debug("MCP connection opened", alias=alias)

    async def _stop_entry(self, alias: str, entry: _PoolEntry) -> None:
        """Fully stop an entry's lifecycle task.

        Sets the stop event (marking any exit as deliberate), waits a grace
        period for ``__aexit__`` to run — this is what returns pydantic-ai's
        refcount to zero — and escalates to cancellation if the task is hung
        (e.g. mid-``__aenter__`` on a black-holed transport).
        """
        entry.stop_event.set()
        task = entry.task
        if task is None or task.done():
            return
        try:
            await asyncio.wait_for(asyncio.shield(task), _TEARDOWN_TIMEOUT_SECONDS)
            return
        except TimeoutError:
            self._logger.warning(
                "MCP lifecycle teardown timed out; cancelling", alias=alias
            )
            task.cancel()
        except asyncio.CancelledError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        except Exception:
            pass
        await asyncio.gather(task, return_exceptions=True)

    async def _ping(self, server: Any, timeout: float) -> bool:
        """True if the server's session answers an MCP ping in time.

        The toolset's FastMCP client (under any ``.prefixed()`` wrapper) pings
        its own session; a disconnected one fails the ping, which degrades to
        "unhealthy".
        """
        client = getattr(unwrap(server), "client", None)
        if client is None:
            return False
        try:
            return bool(await asyncio.wait_for(client.ping(), timeout))
        except BaseException:  # noqa: BLE001 — timeouts, transport ExceptionGroups
            return False

    async def _reconnect(self, alias: str, entry: _PoolEntry) -> bool:
        """Re-enter a dead server (same object; :meth:`_connect_locked` stops
        the old lifecycle first so the transport really re-initialises).
        Bounded per attempt; failure arms exponential backoff."""
        async with self._alias_lock(alias):
            if self._entries.get(alias) is not entry:
                return False  # replaced/removed by a concurrent connect/disconnect
            self._fire_state_change(alias, "reconnecting", None)
            try:
                await asyncio.wait_for(
                    self._connect_locked(alias, entry.server),
                    _RECONNECT_ATTEMPT_TIMEOUT_SECONDS,
                )
            except Exception as exc:
                detail = describe_exception(exc)
                failures = entry.failures + 1
                current = self._entries.get(alias)
                if current is not None and current.state == "dead":
                    # _connect_locked restored the dead record — arm its
                    # backoff for the next sweep.
                    current.failures = failures
                    current.last_error = detail
                    current.next_retry_at = time.monotonic() + min(
                        _RECONNECT_BACKOFF_BASE_SECONDS * (2 ** min(failures - 1, 4)),
                        _RECONNECT_BACKOFF_CAP_SECONDS,
                    )
                self._logger.warning(
                    "MCP reconnect failed",
                    alias=alias,
                    failures=failures,
                    error=detail,
                    exc_info=True,
                )
                self._fire_state_change(alias, "reconnect_failed", detail)
                return False
        self._logger.info("MCP connection restored", alias=alias)
        self._fire_state_change(alias, "reconnected", None)
        return True

    def _on_lifecycle_done(
        self, alias: str, entry: _PoolEntry, task: asyncio.Task[None]
    ) -> None:
        """Death watch: the lifecycle task finished. Deliberate stops set the
        stop_event first; anything else means the transport died on its own."""
        if entry.stop_event.is_set():
            return
        try:
            exc = task.exception()
        except asyncio.CancelledError:
            exc = None
        if self._entries.get(alias) is not entry:
            return  # already replaced
        leaf = primary_leaf(exc) if exc is not None else None
        entry.state = "dead"
        entry.last_error = (
            f"{type(leaf).__name__}: {leaf}"
            if leaf is not None
            else "connection task exited unexpectedly"
        )
        self._logger.warning(
            "MCP connection lost", alias=alias, error=entry.last_error
        )
        self._fire_state_change(alias, "lost", entry.last_error)

    def _fire_state_change(self, alias: str, state: str, error: str | None) -> None:
        """Fan a state change out to the optional callback (fire-and-forget —
        a slow or failing observer must not stall pool operations)."""
        if self._on_state_change is None:
            return

        async def _notify() -> None:
            try:
                await self._on_state_change(alias, state, error)
            except Exception:
                self._logger.warning(
                    "MCP pool state-change callback failed",
                    alias=alias,
                    state=state,
                    exc_info=True,
                )

        task = asyncio.get_running_loop().create_task(_notify())
        self._notify_tasks.add(task)
        task.add_done_callback(self._notify_tasks.discard)

    @staticmethod
    async def _lifecycle(entry: _PoolEntry, ready: asyncio.Future[None]) -> None:
        """Hold a single MCP server context open until signalled to stop.

        ``__aenter__`` and ``__aexit__`` both execute inside *this* task,
        keeping anyio cancel scopes isolated from all other connections.
        """
        try:
            await entry.server.__aenter__()
        except BaseException as exc:
            if not ready.done():
                ready.set_exception(exc)
            return
        if not ready.done():
            ready.set_result(None)
        try:
            await entry.stop_event.wait()
        finally:
            await entry.server.__aexit__(None, None, None)
