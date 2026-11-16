"""``EventRouter`` — a pure, FastAPI-flavoured handler registry.

Importing a module that defines a router and ``@router.on(...)`` handlers has
**no side effects** — it only appends to the router instance. Handlers are
bound to the bus exactly when ``RuntimeEventApp.include_router`` is called at
the composition root, never at import time.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class EventHandlerRegistration:
    """One ``@router.on`` registration: which event type, handler, and scope."""

    event_type: type
    handler: Callable[..., Any]
    scope: str | None


class EventRouter:
    """Collects typed event handlers for one domain. Pure — no bus contact."""

    def __init__(self, *, domain: str) -> None:
        self.domain = domain
        self._registrations: list[EventHandlerRegistration] = []

    @property
    def registrations(self) -> tuple[EventHandlerRegistration, ...]:
        return tuple(self._registrations)

    def on(
        self,
        event_type: type,
        *,
        scope: str | None = None,
    ) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        """Register a handler for ``event_type``. Returns the handler unchanged."""

        def decorator(handler: Callable[..., Any]) -> Callable[..., Any]:
            self._registrations.append(
                EventHandlerRegistration(
                    event_type=event_type,
                    handler=handler,
                    scope=scope,
                )
            )
            return handler

        return decorator
