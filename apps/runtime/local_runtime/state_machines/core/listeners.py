"""Generic python-statemachine listeners."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any


class TransitionPublisherListener[EventT]:
    """Publishes a typed event after every successful transition."""

    def __init__(
        self,
        *,
        event_factory: Callable[..., EventT],
        publish: Callable[[EventT], Any],
    ) -> None:
        self._event_factory = event_factory
        self._publish = publish

    def after_transition(self, **kwargs: Any) -> None:
        event = kwargs["event"]
        source = kwargs["source"]
        target = kwargs["target"]
        self._publish(
            self._event_factory(
                event_id=event.id,
                source_value=source.value,
                target_value=target.value,
            )
        )
