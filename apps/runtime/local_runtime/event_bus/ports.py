"""Boundary Protocols (ports) for the event layer.

State machines, schemas, and sagas depend on these thin Protocols; concrete
adapters (Socket.IO, the system clock, the gateway probe) implement them and
are wired only at the composition root. Keep them small — composition over
inheritance.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Protocol, runtime_checkable

from local_runtime.schemas.events import RuntimeEvent, utcnow


@runtime_checkable
class Clock(Protocol):
    """A source of time. Injected so timing is testable without real sleeps."""

    def now(self) -> datetime: ...


@runtime_checkable
class SocketEmitter(Protocol):
    """Pushes events to connected Socket.IO clients."""

    async def broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        """Emit to all connected clients (not scoped to a chat room)."""
        ...

    async def emit_to_chat(
        self, chat_id: str, event_type: str, payload: dict[str, Any]
    ) -> None:
        """Emit to a single chat's room."""
        ...


@runtime_checkable
class EventPublisher(Protocol):
    """The public publish surface (``RuntimeEventApp`` / typed publishers)."""

    def publish(self, event: RuntimeEvent) -> RuntimeEvent: ...


class SystemClock:
    """Default :class:`Clock` backed by ``utcnow()``."""

    def now(self) -> datetime:
        return utcnow()
