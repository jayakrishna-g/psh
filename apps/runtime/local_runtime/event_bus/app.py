"""``RuntimeEventApp`` — the composition-root facade over the event bus.

The single **public publish surface** (typed publishers call ``publish``;
``RuntimeEventBus._publish`` stays private to the bus). ``include_router`` is
the single, explicit binding site — including the same router twice raises
``DuplicateEventRouterError`` so composition mistakes surface loudly. Holds
``dependency_overrides`` mirroring FastAPI's ``app.dependency_overrides`` for
tests.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, cast

import structlog

from local_runtime.event_bus.context import EventContext
from local_runtime.event_bus.core import RuntimeEventBus
from local_runtime.event_bus.dependencies import resolve_and_call
from local_runtime.event_bus.ports import Clock, SystemClock
from local_runtime.event_bus.router import EventHandlerRegistration, EventRouter
from local_runtime.schemas.events import RuntimeEvent

logger = structlog.get_logger(__name__)


class DuplicateEventRouterError(RuntimeError):
    """Raised when a router is included more than once."""


class RuntimeEventApp:
    """Owns the bus, the DI overrides, and the explicit router-inclusion site."""

    def __init__(
        self,
        *,
        bus: RuntimeEventBus[RuntimeEvent] | None = None,
        clock: Clock | None = None,
        context_factory: Callable[[RuntimeEvent], EventContext] | None = None,
    ) -> None:
        self._bus: RuntimeEventBus[RuntimeEvent] = bus or RuntimeEventBus()
        self._clock: Clock = clock or SystemClock()
        self.dependency_overrides: dict[Callable[..., Any], Callable[..., Any]] = {}
        self._context_factory = context_factory or self._default_context_factory
        self._included: set[int] = set()

    @property
    def bus(self) -> RuntimeEventBus[RuntimeEvent]:
        return self._bus

    def publish[E: RuntimeEvent](self, event: E) -> E:
        """The only public way to publish a fact."""

        # The bus publishes a sequenced copy of the event: the same class.
        return cast(E, self._bus._publish(event))

    async def start(self) -> None:
        """Start delivery for all registered async subscribers.

        Call once from the composition root (e.g. the FastAPI lifespan), under a
        running loop and after all routers are included, so handlers begin
        receiving events regardless of when they were registered."""

        self._bus.start_drains()

    async def close(self) -> None:
        await self._bus.close()

    def include_router(self, router: EventRouter) -> None:
        if id(router) in self._included:
            raise DuplicateEventRouterError(
                f"router for domain {router.domain!r} already included"
            )
        self._included.add(id(router))
        for registration in router.registrations:
            self._bus.subscribe_async(
                self._make_subscriber(registration),
                domain=router.domain,
                scope=registration.scope,
            )

    # ------------------------------------------------------------------
    def _default_context_factory(self, event: RuntimeEvent) -> EventContext:
        return EventContext(event=event, clock=self._clock, logger=logger)

    def _make_subscriber(
        self, registration: EventHandlerRegistration
    ) -> Callable[[RuntimeEvent], Any]:
        handler = registration.handler
        event_type = registration.event_type
        context_factory = self._context_factory

        async def _subscriber(event: RuntimeEvent) -> None:
            if not isinstance(event, event_type):
                return
            await resolve_and_call(
                handler,
                event,
                context_factory=context_factory,
                overrides=self.dependency_overrides,
            )

        # Carry the handler's identity for the bus's listener diagnostics.
        _subscriber.__qualname__ = getattr(handler, "__qualname__", "event_handler")
        _subscriber.__module__ = getattr(handler, "__module__", "")
        _subscriber.__name__ = getattr(handler, "__name__", "event_handler")
        return _subscriber
