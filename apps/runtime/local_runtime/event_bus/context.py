"""``EventContext`` — an injectable dependency for event handlers.

Available *as* a dependency (handlers can take ``ctx: EventContext``), not a
mandatory bag — prefer declaring the specific services a handler needs via
``Depends(...)``. Built per-event by the app's ``context_factory`` so handlers
never reach into module globals.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from local_runtime.event_bus.ports import Clock
from local_runtime.schemas.events import RuntimeEvent


@dataclass(frozen=True, slots=True)
class EventContext:
    """Per-event context handed to handlers that request it."""

    event: RuntimeEvent
    clock: Clock
    logger: Any
