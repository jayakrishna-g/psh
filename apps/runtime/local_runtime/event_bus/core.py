"""Small typed in-process runtime event bus (callback fan-out).

Control-plane *facts* only — never commands. Synchronous, ordered fan-out to
sync subscribers (deterministic: a publish delivers to every matching sync
subscriber, in registration order, before returning). Async subscribers each
own one bounded queue drained by a single task, so delivery stays ordered
without a task-per-event.

Failure isolation: a sync subscriber that raises is logged and the publish
continues. An async subscriber that raises in its drain task, or whose bounded
queue overflows (sync publish cannot backpressure), is logged and **disabled** —
the offending subscriber is detached so a single bad handler never crashes the
bus or zombies a drain loop.

Async drains start as soon as a subscriber is registered under a running loop,
and ``start_drains()`` (called at app startup) starts any registered before the
loop existed — so a published event is never stranded waiting for a later
loop-backed publish.

This replaces an earlier RxPY-backed implementation; the public surface
(`on` / `subscribe_sync` / `subscribe_async` / `latest` / `dispose` /
listener diagnostics / the private `_publish`) is unchanged.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from threading import RLock
from typing import Any, Literal, TypeVar

import structlog

from local_runtime.schemas.events import RuntimeEvent, utcnow

logger = structlog.get_logger(__name__)

EventT = TypeVar("EventT", bound=RuntimeEvent)

SyncEventHandler = Callable[[EventT], Any]
AsyncEventHandler = Callable[[EventT], Awaitable[Any]]
ListenerKind = Literal["sync", "async"]

#: Default bound for each async subscriber's delivery queue. Control-plane
#: traffic is low-frequency; an overflow indicates a stuck subscriber (a bug),
#: which is logged and disabled rather than silently dropped or blocked.
DEFAULT_ASYNC_QUEUE_SIZE = 1024


@dataclass(frozen=True, slots=True)
class RuntimeEventListener:
    """Debug metadata for a registered runtime event listener."""

    subscription_id: int
    listener: str
    module: str
    kind: ListenerKind
    domain: str | None
    scope: str | None

    @property
    def qualified_name(self) -> str:
        return f"{self.module}.{self.listener}"

    def as_mapping(self) -> dict[str, str | int | None]:
        return {
            "subscription_id": self.subscription_id,
            "listener": self.listener,
            "module": self.module,
            "qualified_name": self.qualified_name,
            "kind": self.kind,
            "domain": self.domain,
            "scope": self.scope,
        }


class Subscription:
    """Opaque handle returned by ``subscribe_*``; ``dispose()`` detaches it."""

    __slots__ = ("_bus", "id")

    def __init__(self, bus: RuntimeEventBus[Any], subscription_id: int) -> None:
        self._bus = bus
        self.id = subscription_id

    def dispose(self) -> None:
        self._bus._detach(self.id)


class _Registration[EventT: RuntimeEvent]:
    """Internal per-subscriber state."""

    __slots__ = (
        "id",
        "kind",
        "domain",
        "scope",
        "handler",
        "listener",
        "queue",
        "task",
    )

    def __init__(
        self,
        *,
        subscription_id: int,
        kind: ListenerKind,
        domain: str | None,
        scope: str | None,
        handler: Callable[..., Any],
        listener: RuntimeEventListener,
        queue: asyncio.Queue[EventT] | None,
    ) -> None:
        self.id = subscription_id
        self.kind = kind
        self.domain = domain
        self.scope = scope
        self.handler = handler
        self.listener = listener
        self.queue = queue
        self.task: asyncio.Task[None] | None = None


class RuntimeEventBus[EventT: RuntimeEvent]:
    """In-process typed event bus with sync + async subscribers."""

    def __init__(self, *, async_queue_size: int = DEFAULT_ASYNC_QUEUE_SIZE) -> None:
        self._registrations: dict[int, _Registration[EventT]] = {}
        self._latest: dict[tuple[str, str], EventT] = {}
        self._sequences: dict[tuple[str, str], int] = {}
        self._async_queue_size = async_queue_size
        self._counter = 0
        self._lock = RLock()
        self._drains: set[asyncio.Task[None]] = set()
        self._closed = False

    # ------------------------------------------------------------------
    # Subscription
    # ------------------------------------------------------------------
    def on(
        self,
        *,
        domain: str | None = None,
        scope: str | None = None,
    ) -> Callable[[SyncEventHandler[EventT] | AsyncEventHandler[EventT]], Any]:
        """Decorator registration for sync or async subscribers."""

        def decorator(
            handler: SyncEventHandler[EventT] | AsyncEventHandler[EventT],
        ) -> SyncEventHandler[EventT] | AsyncEventHandler[EventT]:
            if inspect.iscoroutinefunction(handler):
                subscription = self.subscribe_async(
                    handler,
                    domain=domain,
                    scope=scope,
                )
            else:
                subscription = self.subscribe_sync(
                    handler,
                    domain=domain,
                    scope=scope,
                )
            # Tag the handler so its owner can dispose of it later. A function
            # takes attributes, which a Callable type cannot declare, so the
            # tag goes into its namespace directly.
            vars(handler)["__runtime_event_subscription__"] = subscription
            return handler

        return decorator

    def subscribe_sync(
        self,
        handler: SyncEventHandler[EventT],
        *,
        domain: str | None = None,
        scope: str | None = None,
    ) -> Subscription:
        """Subscribe a synchronous handler (called inline during publish)."""

        return self._register(handler, kind="sync", domain=domain, scope=scope)

    def subscribe_async(
        self,
        handler: AsyncEventHandler[EventT],
        *,
        domain: str | None = None,
        scope: str | None = None,
    ) -> Subscription:
        """Subscribe an async handler (owns a bounded queue + one drain task)."""

        return self._register(handler, kind="async", domain=domain, scope=scope)

    def dispose(self, subscription: Any) -> None:
        """Unregister a subscription returned by ``subscribe_*``."""

        sub_id = (
            subscription.id
            if isinstance(subscription, Subscription)
            else id(subscription)
        )
        self._detach(sub_id)

    def start_drains(self) -> None:
        """Ensure every async subscriber has a running drain task.

        Call once from app startup (under a running loop), after subscribers are
        registered, so any subscriber registered before the loop existed begins
        draining and no published event is left stranded. Idempotent."""

        with self._lock:
            regs = [
                reg for reg in self._registrations.values() if reg.kind == "async"
            ]
        for reg in regs:
            self._ensure_drain(reg)

    # ------------------------------------------------------------------
    # Reads
    # ------------------------------------------------------------------
    def latest(self, domain: str, scope_key: str) -> EventT | None:
        """Return the latest event for a domain/scope pair."""

        return self._latest.get((domain, scope_key))

    def listeners(self) -> tuple[RuntimeEventListener, ...]:
        """Return registered listeners tracked through this bus API."""

        with self._lock:
            return tuple(reg.listener for reg in self._registrations.values())

    def listener_mapping(self) -> list[dict[str, str | int | None]]:
        """Return a serializable listener mapping for diagnostics."""

        return [listener.as_mapping() for listener in self.listeners()]

    def format_listeners(self) -> str:
        """Return a readable listener mapping for logs or debugging."""

        listeners = self.listeners()
        if not listeners:
            return "No runtime event listeners registered."
        lines = ["Runtime event listeners:"]
        for listener in listeners:
            domain = listener.domain or "*"
            scope = listener.scope or "*"
            lines.append(
                f"- {domain}/{scope}: {listener.qualified_name} [{listener.kind}]"
            )
        return "\n".join(lines)

    def print_listeners(self) -> str:
        """Print and return the readable listener mapping."""

        output = self.format_listeners()
        print(output)
        return output

    # ------------------------------------------------------------------
    # Publish (private boundary for typed producers)
    # ------------------------------------------------------------------
    def _publish(self, event: EventT) -> EventT:
        """Assign a per-scope sequence, snapshot the latest, then fan out."""

        scope_key = event.scope_key or ""
        key = (event.domain, scope_key)
        with self._lock:
            sequence = self._sequences.get(key, 0) + 1
            self._sequences[key] = sequence
            sequenced = event.model_copy(
                update={"sequence": sequence, "timestamp": utcnow()}
            )
            # latest is set *before* fan-out so a subscriber can read it back.
            self._latest[key] = sequenced
            # snapshot the matching registrations so subscribe/dispose during
            # delivery cannot corrupt iteration.
            targets = [
                reg
                for reg in self._registrations.values()
                if self._matches(reg, sequenced)
            ]
        for reg in targets:
            if reg.kind == "sync":
                self._deliver_sync(reg, sequenced)
            else:
                self._deliver_async(reg, sequenced)
        return sequenced

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------
    def _register(
        self,
        handler: Callable[..., Any],
        *,
        kind: ListenerKind,
        domain: str | None,
        scope: str | None,
    ) -> Subscription:
        with self._lock:
            self._counter += 1
            sub_id = self._counter
        listener = RuntimeEventListener(
            subscription_id=sub_id,
            listener=getattr(
                handler,
                "__qualname__",
                getattr(handler, "__name__", repr(handler)),
            ),
            module=getattr(handler, "__module__", ""),
            kind=kind,
            domain=domain,
            scope=scope,
        )
        queue: asyncio.Queue[EventT] | None = (
            asyncio.Queue(maxsize=self._async_queue_size) if kind == "async" else None
        )
        reg = _Registration(
            subscription_id=sub_id,
            kind=kind,
            domain=domain,
            scope=scope,
            handler=handler,
            listener=listener,
            queue=queue,
        )
        with self._lock:
            if self._closed:
                raise RuntimeError("Runtime event bus is closed")
            self._registrations[sub_id] = reg
        if kind == "async":
            # Start draining now when a loop is running (the app registers
            # subscribers under its lifespan loop), so delivery never depends on
            # a later publish to spin up the drain.
            self._ensure_drain(reg)
        return Subscription(self, sub_id)

    def _detach(self, subscription_id: int) -> None:
        with self._lock:
            reg = self._registrations.pop(subscription_id, None)
        if reg is not None and reg.task is not None:
            reg.task.cancel()

    async def close(self) -> None:
        """Wait until subscribers can no longer write Runtime storage."""
        with self._lock:
            self._closed = True
            tasks = list(self._drains)
            self._registrations.clear()
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def _deliver_sync(self, reg: _Registration[EventT], event: EventT) -> None:
        try:
            reg.handler(event)
        except Exception as exc:  # isolate: log and keep going
            self._log_failure("Runtime event subscriber failed", reg, event, exc)

    def _deliver_async(self, reg: _Registration[EventT], event: EventT) -> None:
        if reg.queue is None:
            return
        try:
            reg.queue.put_nowait(event)
        except asyncio.QueueFull:
            logger.warning(
                "Runtime event subscriber queue overflow; disabling subscriber",
                domain=event.domain,
                scope_key=event.scope_key,
                sequence=event.sequence,
                subscriber=reg.listener.qualified_name,
            )
            self._detach(reg.id)
            return
        self._ensure_drain(reg)

    def _ensure_drain(self, reg: _Registration[EventT]) -> None:
        if self._closed or reg.id not in self._registrations:
            return
        if reg.task is not None and not reg.task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # No loop yet. Any already-queued event stays in the bounded queue
            # (nothing is dropped) and is delivered once a drain starts — via
            # start_drains() at app startup or the next loop-backed publish.
            logger.debug(
                "Async subscriber has no running loop yet; drain deferred",
                subscriber=reg.listener.qualified_name,
            )
            return
        reg.task = loop.create_task(self._drain(reg))
        self._drains.add(reg.task)
        reg.task.add_done_callback(self._drains.discard)

    async def _drain(self, reg: _Registration[EventT]) -> None:
        queue = reg.queue
        if queue is None:
            return
        while True:
            event = await queue.get()
            try:
                await reg.handler(event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # isolate: one bad event must not kill the drain
                # Log-and-continue: a transient saga-handler failure (a flaky
                # Socket.IO send, a provider hiccup) must NOT permanently disable
                # routing for the whole domain — the subscriber stays registered
                # and processes the next event (CR-003). Deliberate disabling is
                # reserved for queue overflow (a stuck subscriber), handled at
                # publish time via put_nowait/QueueFull — not here.
                self._log_failure(
                    "Runtime async event subscriber failed", reg, event, exc
                )

    def _log_failure(
        self,
        message: str,
        reg: _Registration[EventT],
        event: EventT,
        exc: Exception,
    ) -> None:
        exc.__suppress_context__ = True
        logger.warning(
            message,
            domain=event.domain,
            scope_key=event.scope_key,
            sequence=event.sequence,
            subscriber=reg.listener.qualified_name,
            exc_info=(type(exc), exc, exc.__traceback__),
        )

    @staticmethod
    def _matches(reg: _Registration[EventT], event: EventT) -> bool:
        if reg.domain is not None and event.domain != reg.domain:
            return False
        if reg.scope is not None and event.scope_key != reg.scope:
            return False
        return True
