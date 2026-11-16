"""python-statemachine listeners for ChatLifecycle."""

from __future__ import annotations

from typing import Any

from local_runtime.chatlifecycle.events import (
    ChatLifecycleEvent,
)
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import (
    ChatLifecycleTransition,
)
from local_runtime.chatlifecycle.states import (
    canonical_state,
)
from local_runtime.state_machines.core.listeners import TransitionPublisherListener


class ChatLifecyclePublisherListener:
    """Publishes ChatLifecycle events from the transition boundary only."""

    def __init__(
        self, *, chat_id: str, publisher: ChatLifecyclePublisher
    ) -> None:
        self._listener = TransitionPublisherListener(
            event_factory=lambda *, event_id, source_value, target_value: (
                ChatLifecycleTransition(
                    chat_id=chat_id,
                    scope_key=chat_id,
                    event=ChatLifecycleEvent(event_id),
                    from_state=canonical_state(source_value),
                    to_state=canonical_state(target_value),
                )
            ),
            publish=publisher.publish_transition,
        )

    def after_transition(self, **kwargs: Any) -> None:
        self._listener.after_transition(**kwargs)
