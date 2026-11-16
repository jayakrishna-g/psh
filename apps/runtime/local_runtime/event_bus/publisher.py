"""Typed domain publishers — the only public way to emit a domain's facts.

A publisher is a thin object (composition over inheritance) holding a reference
to the ``RuntimeEventApp``. Subclasses add intention-revealing methods that
build the ``RuntimeEvent`` envelope internally, so extension authors never
hand-build envelopes or touch the core bus.
"""

from __future__ import annotations

from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.schemas.events import RuntimeEvent


class DomainPublisher:
    """Base for typed domain publishers."""

    def __init__(self, app: RuntimeEventApp) -> None:
        self._app = app

    def _emit[E: RuntimeEvent](self, event: E) -> E:
        return self._app.publish(event)
